/**
 * 自动举报直播间弹幕（LiveTool 抽屉）。
 *
 * 链路（已实测取证，房间 9990337 / 475252）：
 *   插件自己的 Ex_WebSocket_UnLogin 收到 chatmsg → 本包处理器按关键词规则挑中；
 *   提交走页面已登录的那条 GS 长连接：socketProxy.socket.GS.send(...)，
 *   报文形状与斗鱼举报面板 reportHandle 完全一致（third_518193b.js：
 *   {type:"chatmsgrep", rept:0, subt:<类型位掩码>, otres:<理由文字>,
 *    chatmsgid:<弹幕 cid>, rid:<房间号>, suid:<rel||"">, pid:<pid||"">}）。
 *
 * chatmsg 报文里没有 rel / pid，面板本身就允许空串（rel||""、pid||""），这里同样留空。
 * 服务端受理结果只回 {type:"chatmsgrep", state:"1"}，面板不弹任何提示，
 * 所以这里也不假装有回执 —— 只在控制台留一条可核对的记录。
 *
 * 类型位掩码来自举报面板 types=[0,1,2,4,8,16,32,128]，面板的 6 个可选项实际按位是
 *   types[1]=1 / types[2]=2 / types[3]=4 / types[4]=8 / types[5]=16 / types[7]=128：
 *   1 垃圾广告营销 / 2 侮辱谩骂 / 4 违法反动 / 8 淫秽色情 / 16 嘲讽·不友善 / 128 网络暴力。
 *   注意 32（types[6]）在面板里没有任何选项使用，早期把 32 当网络暴力是错的 ——
 *   旧规则里存的 32 在 typeBits() 里按旧含义迁到 128。
 *   面板自己填了理由文字会把它再或上一个 types[7]（也就是 128 网络暴力），这里不跟：
 *   那会把每条带理由的举报都标成网络暴力，理由文字照原样进 otres 就够。
 *   举报面板的选项本身可多选，规则里的类型同样是位掩码：选几个就按位或累加（1|2=3），
 *   旧规则里存的单个位（"1"）照旧能吃，不需要迁移。
 *
 * 限速与优先级：
 *   多条命中不会连着往外喷 —— 相邻两条举报至少间隔 LIVE_TOOL_REPORT_MIN_INTERVAL，
 *   间隔内命中的先入队，到点再发（队列有上限，满了就丢并告警，不会无限堆内存）。
 *   规则按 priority 从大到小匹配，priority 相同按添加先后（旧规则没写 priority 视作 0）。
 */

const LiveTool_Report_TYPES = [
    ["1", "垃圾广告营销"],
    ["2", "侮辱谩骂"],
    ["4", "违法反动"],
    ["8", "淫秽色情"],
    ["16", "嘲讽/不友善"],
    ["128", "网络暴力"]
];

/* 相邻两条举报的最小间隔（毫秒）：默认 1 秒，面板可改，存 ExSave_ReportInterval。
   ponytail: 上限 10 秒（再慢就没意义了）、下限 0，够用；真需要更细的分级再说。 */
const LIVE_TOOL_REPORT_INTERVAL_DEFAULT = 1000;
const LIVE_TOOL_REPORT_INTERVAL_MAX = 10000;
let LIVE_TOOL_REPORT_MIN_INTERVAL = LIVE_TOOL_REPORT_INTERVAL_DEFAULT;
/* 排队上限：连发命中时不会无限堆内存，超出的直接丢弃并告警。 ponytail: 50 条够用，真不够再调。 */
const LIVE_TOOL_REPORT_QUEUE_MAX = 50;

let isReportOn = false;
/* 规则：{ 关键词: { type: "位掩码字符串", reason: "理由文字（可空）", priority: 数字 } } */
let reportWordList = {};
/* 已经提交过的弹幕 id：同一条弹幕只举报一次（重复提交对服务端无意义，也容易触发风控） */
let reportDoneCids = {};
/* 限速队列：间隔内命中的弹幕排在这里，由 reportTimer 逐条放出 */
let reportQueue = [];
let reportTimer = 0;
let reportLastSentAt = 0;
/* 规则排序缓存：input 是规则表的 JSON 快照，规则一变（增删改 / 换房重载）就失效 */
let reportRuleCache = { input: null, list: [] };


/* 举报成功弹窗（页面 .UserCardReportResult）与我们的报文是同一个来源：
   斗鱼在 chatmsgrep 这条通道上挂着 BarrageRecordServices.onReportRes
   （subscribe("chatmsgrep") → dispatch({reportRes, resVisible:true})），
   所以手动举报和这里的自动举报，提交后页面都会弹那个居中的大弹窗。
   不去摘页面自己的订阅（摘了它自己的举报面板也会失灵），只把渲染出来的弹窗整块收掉，
   换成与自动签到一致的通知 —— showMessage 走的就是 NoticeJs 的 bottomLeft（左下角）。 */
const LIVE_TOOL_REPORT_RESULT_SELECTOR = ".UserCardReportResult";
let reportResultObserver = null;

function LiveTool_Report_watchResult() {
    if (reportResultObserver || typeof MutationObserver !== "function") return;
    reportResultObserver = new MutationObserver(function (mutations) {
        for (let i = 0; i < mutations.length; i++) {
            let added = mutations[i].addedNodes;
            for (let j = 0; j < added.length; j++) {
                if (LiveTool_Report_suppressResult(added[j])) return;
            }
        }
    });
    reportResultObserver.observe(document.body, { childList: true, subtree: true });
}

/**
 * 命中「举报成功」弹窗就把整个 portal 藏掉（遮罩与弹窗并排放在同一个容器里），
 * 再补一条左下角通知。返回 true 表示这次真的处理了一个新弹窗。
 *
 * 只隐藏、不删 Node —— 这层 markup 是页面 React 渲染的，节点被外部摘掉后
 * 它下次卸载时会在自己的 removeChild 上抛 NotFoundError（举报面板会跟着失灵）。
 * 用 data 标记记住处理过谁，同一次渲染的后续记录就不会重复补通知。
 */
function LiveTool_Report_suppressResult(node) {
    if (!node || node.nodeType != 1) return false;
    let hit = null;
    if (node.matches && node.matches(LIVE_TOOL_REPORT_RESULT_SELECTOR)) {
        hit = node;
    } else if (node.querySelector) {
        hit = node.querySelector(LIVE_TOOL_REPORT_RESULT_SELECTOR);
    }
    if (!hit) return false;
    let wrap = hit.closest ? hit.closest(".dy-Modal-wrap") : null;
    let portal = wrap && wrap.parentNode ? wrap.parentNode : null;
    let target = portal && portal.nodeType == 1 ? portal : (wrap || hit);
    if (target.getAttribute && target.getAttribute("data-douyuex-suppressed")) {
        return false;
    }
    if (target.setAttribute) target.setAttribute("data-douyuex-suppressed", "1");
    if (target.style) target.style.setProperty("display", "none", "important");
    let msgEl = hit.querySelector(LIVE_TOOL_REPORT_RESULT_SELECTOR + "-msg");
    let text = msgEl && msgEl.textContent ? msgEl.textContent.trim() : "举报成功";
    if (typeof showMessage === "function") {
        showMessage("【自动举报】" + text, "success");
    } else {
        ExGuard_warn("自动举报", "showMessage 不可用，本次成功提示被吞：" + text);
    }
    return true;
}

function initPkg_LiveTool_Report() {
    LiveTool_Report_insertDom();
    LiveTool_Report_insertFunc();
    initPkg_Report_Set();
    LiveTool_Report_watchResult();
}

function LiveTool_Report_insertDom() {
    let cellTitle = ExUI.stack({
        html: `
            <span id='report__title'>自动举报</span>
            <span class='ui-cell__desc'>命中关键词的弹幕自动举报</span>
        `,
        cls: "ui-cell__title"
    });
    let cellOption = ExUI.stack({
        html: ExUI.stack({
            html: `
                <input type="checkbox" class="sign-checkbox" id="report__switch" tabindex="0">
            `,
            cls: "ui-cell__switch"
        }),
        cls: "ui-cell__option"
    });
    let panel = ExUI.stack({
        html: `
            <select id='report__select'>
            </select>
            <div class="report__option">
                <label>词：<input id="report__word" type="text" placeholder="re(正则)=期望匹配" title="普通词：弹幕包含即命中；re(正则)=期望匹配：用正则匹配弹幕，且首个匹配必须与「期望匹配」完全相等才算命中"/></label>
                <label class="report__types-label">类型：<span id="report__types" class="report__types"></span><select id="report__type" title="选一个举报理由就加一个标签，点标签可以删掉"></select></label>
                <label>优先级：<input id="report__priority" type="text" maxlength="3" placeholder="越大越先匹配" title="数字，越大越优先；同优先级按添加先后"/></label>
                <label>理由：<input id="report__reason" type="text" maxlength="100" placeholder="可留空，填了按「其它」一并提交"/></label>
                <label>间隔：<input id="report__interval" type="text" maxlength="4" placeholder="秒，默认1" title="相邻两条举报的最小间隔（秒），0 = 不限速，最大 10"/></label>
            </div>
        `,
        legacy: "report__panel"
    });
    /* 抽屉只是面板，不该继承 .ui-stack 的 display:flex —— 去掉该类，默认收起回到单类选择器 */
    panel = panel.replace('class="ui-stack ', 'class="');
    panel = panel.replace(/<\/div>$/, "<div class='ui-cell__actions'><input type='button' id='report__add' value='添加' /><input type='button' id='report__del' value='删除' /></div></div>");

    let typeSelect = null;
    let cell = ExUI.node(ExUI.stack({ html: cellTitle + cellOption + panel, cls: "ui-cell" }));
    if (cell) typeSelect = cell.querySelector("#report__type");
    if (typeSelect) {
        /* 第一项是占位：选完就跳回它，下一次还能再挑一个类型 */
        typeSelect.options.add(new Option("＋ 添加举报类型", "0"));
        for (let i = 0; i < LiveTool_Report_TYPES.length; i++) {
            typeSelect.options.add(new Option(LiveTool_Report_TYPES[i][1], LiveTool_Report_TYPES[i][0]));
        }
        typeSelect.selectedIndex = 0;
    }
    LiveTool_Report_setTypeChips(cell ? cell.querySelector("#report__types") : null, 1);

    let container = document.getElementsByClassName("livetool")[0];
    if (container) {
        container.insertBefore(cell, container.childNodes[0]);
    } else {
        ExGuard_warn("自动举报", "未找到 .livetool 容器，面板未插入（该模块不启用）");
    }
}

function LiveTool_Report_insertFunc() {
    let switchEl = document.getElementById("report__switch");
    let titleEl = document.getElementById("report__title");
    let panelEl = document.getElementsByClassName("report__panel")[0];
    let selectEl = document.getElementById("report__select");
    if (!switchEl || !titleEl || !panelEl || !selectEl) {
        ExGuard_warn("自动举报", "面板控件缺失，忽略本次绑定");
        return;
    }

    switchEl.addEventListener("click", function () {
        isReportOn = !!switchEl.checked;
        if (!isReportOn) LiveTool_Report_clearQueue();
        saveData_isReport();
    });

    let intervalEl = document.getElementById("report__interval");
    if (intervalEl) {
        intervalEl.addEventListener("change", function () {
            LIVE_TOOL_REPORT_MIN_INTERVAL = LiveTool_Report_interval(intervalEl.value);
            intervalEl.value = String(LIVE_TOOL_REPORT_MIN_INTERVAL / 1000);
            localStorage.setItem("ExSave_ReportInterval", String(LIVE_TOOL_REPORT_MIN_INTERVAL));
        });
    }

    titleEl.addEventListener("click", function () {
        if (panelEl.style.display !== "block" && panelEl.style.display !== "flex") {
            panelEl.style.display = "flex";
            LiveTool_hideDrawerPanelsExcept("report__panel");
        } else {
            panelEl.style.display = "none";
        }
    });

    selectEl.onclick = function () {
        if (this.options.length == 0) {
            return;
        }
        let word = this.options[this.selectedIndex].text;
        let item = reportWordList[word] || {};
        let wordEl = document.getElementById("report__word");
        let typeEl = document.getElementById("report__type");
        let reasonEl = document.getElementById("report__reason");
        let priorityEl = document.getElementById("report__priority");
        if (!wordEl || !typeEl || !reasonEl || !priorityEl) {
            return;
        }
        wordEl.value = word;
        LiveTool_Report_setTypeChips(document.getElementById("report__types"), item.type);
        priorityEl.value = String(LiveTool_Report_number(item.priority));
        reasonEl.value = String(item.reason || "");
    };

    /* 点标签即去掉那个举报理由（标签是动态加的，用事件委托） */
    let typesEl = document.getElementById("report__types");
    if (typesEl) {
        typesEl.addEventListener("click", function (event) {
            let chip = event.target;
            while (chip && chip != typesEl && typeof chip.getAttribute === "function") {
                if (chip.getAttribute("data-bit")) {
                    chip.parentNode.removeChild(chip);
                    return;
                }
                chip = chip.parentNode;
            }
        });
    }

    /* 类型下拉：选一个就追加一个标签，选完跳回占位项，下一次还能再挑 */
    let typeEl = document.getElementById("report__type");
    if (typeEl) {
        typeEl.addEventListener("change", function () {
            let index = typeEl.selectedIndex;
            let one = index >= 0 ? Number(typeEl.options[index].value) : 0;
            if (one > 0) {
                LiveTool_Report_addTypeChip(document.getElementById("report__types"), one);
            }
            typeEl.selectedIndex = 0;
        });
    }

    let addEl = document.getElementById("report__add");
    if (addEl) {
        addEl.addEventListener("click", function () {
            let wordEl = document.getElementById("report__word");
            let typeEl = document.getElementById("report__type");
            let reasonEl = document.getElementById("report__reason");
            let priorityEl = document.getElementById("report__priority");
            if (!wordEl || !typeEl || !reasonEl || !priorityEl) {
                return;
            }
            let word = wordEl.value;
            if (word == "") {
                return;
            }
            /* 类型标签按位或合成一个掩码，一个标签都不剩就回落到垃圾广告营销 */
            let type = String(LiveTool_Report_chipBits(document.getElementById("report__types")) || 1);
            let reason = String(reasonEl.value || "");
            let priority = LiveTool_Report_number(priorityEl.value);
            if (reportWordList.hasOwnProperty(word)) {
                showMessage("【自动举报】规则「" + word + "」已存在，已更新", "info");
            }
            reportWordList[word] = { type: type, reason: reason, priority: priority };
            let select = document.getElementById("report__select");
            if (select && !LiveTool_Report_hasOption(select, word)) {
                select.options.add(new Option(word, ""));
            }
            saveData_Report();
        });
    }

    let delEl = document.getElementById("report__del");
    if (delEl) {
        delEl.addEventListener("click", function () {
            let select = document.getElementById("report__select");
            if (!select || select.options.length == 0) {
                return;
            }
            let word = select.options[select.selectedIndex].text;
            delete reportWordList[word];
            select.options.remove(select.selectedIndex);
            saveData_Report();
        });
    }
}

function LiveTool_Report_hasOption(select, word) {
    for (let i = 0; i < select.options.length; i++) {
        if (select.options[i].text === word) return true;
    }
    return false;
}

function saveData_Report() {
    localStorage.setItem("ExSave_Report", JSON.stringify(reportWordList));
}

function saveData_isReport() {
    let roomIds = [];
    let raw = localStorage.getItem("ExSave_isReport");
    if (raw != null) {
        let parsed = JSON.parse(raw) || {};
        if ("rooms" in parsed == true) {
            roomIds = parsed.rooms || [];
        }
    }
    let index = roomIds.indexOf(rid);
    if (isReportOn == true) {
        if (index == -1) roomIds.push(rid);
    } else if (index != -1) {
        roomIds.splice(index, 1);
    }
    localStorage.setItem("ExSave_isReport", JSON.stringify({ rooms: roomIds }));
}

function initPkg_Report_Set() {
    let rawInterval = localStorage.getItem("ExSave_ReportInterval");
    let storedMs = rawInterval == null ? LIVE_TOOL_REPORT_INTERVAL_DEFAULT : Number(rawInterval);
    if (isNaN(storedMs) || storedMs < 0) {
        storedMs = LIVE_TOOL_REPORT_INTERVAL_DEFAULT;
    }
    if (storedMs > LIVE_TOOL_REPORT_INTERVAL_MAX) {
        storedMs = LIVE_TOOL_REPORT_INTERVAL_MAX;
    }
    LIVE_TOOL_REPORT_MIN_INTERVAL = storedMs;
    let intervalEl = document.getElementById("report__interval");
    if (intervalEl) intervalEl.value = String(LIVE_TOOL_REPORT_MIN_INTERVAL / 1000);

    let raw = localStorage.getItem("ExSave_Report");
    if (raw != null) {
        let parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
            reportWordList = parsed;
            let select = document.getElementById("report__select");
            if (select) {
                for (let key in parsed) {
                    if (parsed.hasOwnProperty(key)) {
                        select.options.add(new Option(key, ""));
                    }
                }
            }
        }
    }

    raw = localStorage.getItem("ExSave_isReport");
    let roomIds = [];
    if (raw != null) {
        let parsed = JSON.parse(raw) || {};
        if ("rooms" in parsed == true) {
            roomIds = parsed.rooms || [];
        }
    }
    isReportOn = roomIds.indexOf(rid) != -1;
    let switchEl = document.getElementById("report__switch");
    if (switchEl) switchEl.checked = isReportOn;
}

/** 取页面自己那条已登录的长连接（只有它能举报：匿名连接发 chatmsgrep 直接报错）。 */
function LiveTool_Report_gs() {
    let pageWin = typeof exPageWindow === "function" ? exPageWindow() : null;
    let proxy = pageWin && pageWin.socketProxy;
    let gs = proxy && proxy.socket && proxy.socket.GS;
    return gs && typeof gs.send === "function" ? gs : null;
}

/** 规则里的类型 → 位掩码。旧规则存单个位（"1"），新规则存合并结果（"3"），都按位或吃。 */
function LiveTool_Report_typeBits(value) {
    let bits = 0;
    let parts = String(value == null ? "" : value).split(",");
    for (let i = 0; i < parts.length; i++) {
        let one = Number(parts[i].trim());
        if (!isNaN(one) && one > 0) bits = bits | one;
    }
    /* 旧规则把 32 当网络暴力（面板里 32 其实没有选项，网络暴力是 128）：按旧含义迁过来 */
    if ((bits & 32) != 0) bits = (bits & ~32) | 128;
    return bits || 1;
}

/** 位掩码里设置的那几位 → 类型列表（下标与 LiveTool_Report_TYPES 对应）。 */
function LiveTool_Report_typeChips(bits) {
    let list = [];
    for (let i = 0; i < LiveTool_Report_TYPES.length; i++) {
        let one = Number(LiveTool_Report_TYPES[i][0]);
        if ((one & bits) != 0) list.push(one);
    }
    return list;
}

/** 把位掩码画成标签：已有类型就显示名字，位掩码里有但列表外的（旧数据）按数字兜底。 */
function LiveTool_Report_setTypeChips(holder, value) {
    if (!holder) return;
    let bits = LiveTool_Report_typeBits(value);
    holder.innerHTML = "";
    let list = LiveTool_Report_typeChips(bits);
    for (let i = 0; i < list.length; i++) {
        LiveTool_Report_addTypeChip(holder, list[i]);
    }
    if (list.length == 0) {
        holder.setAttribute("data-bits", String(bits));
        holder.appendChild(document.createTextNode(String(bits)));
    }
}

/** 追加一个类型标签（已经有的就不重复加）。标签自己带 data-bit，点一下即删除。 */
function LiveTool_Report_addTypeChip(holder, bit) {
    if (!holder || !bit) return;
    let one = Number(bit);
    if (isNaN(one) || one <= 0) return;
    let old = holder.querySelector('[data-bit="' + one + '"]');
    if (old) return;
    let name = "类型" + one;
    for (let i = 0; i < LiveTool_Report_TYPES.length; i++) {
        if (Number(LiveTool_Report_TYPES[i][0]) == one) name = LiveTool_Report_TYPES[i][1];
    }
    let chip = document.createElement("span");
    chip.className = "report__type-chip";
    chip.setAttribute("data-bit", String(one));
    chip.setAttribute("title", "点一下去掉这个举报理由");
    chip.appendChild(document.createTextNode(name + " ×"));
    holder.appendChild(chip);
}

/** 标签集合 → 位掩码。 */
function LiveTool_Report_chipBits(holder) {
    if (!holder) return 0;
    let chips = holder.querySelectorAll("[data-bit]");
    let bits = 0;
    for (let i = 0; i < chips.length; i++) {
        let one = Number(chips[i].getAttribute("data-bit"));
        if (!isNaN(one) && one > 0) bits = bits | one;
    }
    return bits;
}

/** 把面板里填的优先级转成数字：空/非数字一律按 0（=最低，也就是旧规则的行为）。 */
function LiveTool_Report_number(value) {
    let num = parseInt(value, 10);
    return isNaN(num) ? 0 : num;
}

/** 面板里的间隔（秒）→ 毫秒：非数字回落到默认，负数按 0，超过上限截顶。 */
function LiveTool_Report_interval(value) {
    let sec = parseFloat(value);
    if (isNaN(sec) || sec < 0) return LIVE_TOOL_REPORT_INTERVAL_DEFAULT;
    let ms = Math.round(sec * 1000);
    return ms > LIVE_TOOL_REPORT_INTERVAL_MAX ? LIVE_TOOL_REPORT_INTERVAL_MAX : ms;
}

/**
 * 真的把报文发出去。返回 false = 没交出去（连接没就绪 / 报文异常），原因只写日志，不打扰用户。
 * packetRid 用报文自己的 rid（页面全局 rid 在靓号房间可能与真实房间号不同）。
 */
function LiveTool_Report_send(cid, typeBits, reason, packetRid) {
    if (!cid) {
        ExGuard_warn("自动举报", "弹幕报文缺少 cid，本条跳过");
        return false;
    }
    let gs = LiveTool_Report_gs();
    if (!gs) {
        ExGuard_warn("自动举报", "未找到页面 socketProxy.socket.GS（举报通道没就绪），本条跳过");
        return false;
    }
    /* 只发规则里选中的类型位；填理由不再额外置位（面板那个 types[7]=128 就是网络暴力） */
    let bits = Number(typeBits) || 0;
    let text = String(reason || "");
    try {
        gs.send({
            type: "chatmsgrep",
            rept: 0,
            subt: bits,
            otres: text,
            chatmsgid: String(cid),
            rid: String(packetRid || rid || ""),
            suid: "",
            pid: ""
        });
    } catch (e) {
        ExGuard_warn("自动举报", "举报报文发送失败：" + ((e && e.message) || e));
        return false;
    }
    reportLastSentAt = Date.now();
    console.log("[DouyuEx][自动举报] 已提交：cid=" + cid + " 类型=" + bits + " 理由=" + (text || "（空）"));
    return true;
}

/**
 * 限速入口：距上一条不到最小间隔就先排队，到点自动放出。
 * 受理即记入 reportDoneCids —— 排队中的 cid 再收到一次会被入口直接挡掉，不会重复入队。
 */
function LiveTool_Report_submit(item, packetRid) {
    let wait = reportLastSentAt + LIVE_TOOL_REPORT_MIN_INTERVAL - Date.now();
    if (wait <= 0 && reportQueue.length == 0) {
        /* 发失败（通道没就绪）不记 done：同一条弹幕后续再到达时还能重试 */
        if (!LiveTool_Report_send(item.cid, item.type, item.reason, packetRid)) {
            return false;
        }
        LiveTool_Report_markDone(item.cid);
        return true;
    }
    if (reportQueue.length >= LIVE_TOOL_REPORT_QUEUE_MAX) {
        ExGuard_warn("自动举报", "排队已满（" + LIVE_TOOL_REPORT_QUEUE_MAX + " 条），cid=" + item.cid + " 本条丢弃");
        return false;
    }
    /* 入队即记 done —— 排队中的 cid 再次到达会被入口挡掉，不会重复占队位 */
    LiveTool_Report_markDone(item.cid);
    reportQueue.push({ cid: item.cid, type: item.type, reason: item.reason, packetRid: packetRid });
    if (reportTimer == 0) {
        let delay = wait > 0 ? wait : LIVE_TOOL_REPORT_MIN_INTERVAL;
        reportTimer = setTimeout(LiveTool_Report_drain, delay);
    }
    return true;
}

/** 关开关时清空排队中的举报并停表：开关关了就不该再有报文从队列里漏出去。 */
function LiveTool_Report_clearQueue() {
    reportQueue = [];
    if (reportTimer != 0) {
        clearTimeout(reportTimer);
        reportTimer = 0;
    }
}

/** 队列放出一条后按间隔继续排下一条；队列空了就停表，避免空转。 */
function LiveTool_Report_drain() {
    reportTimer = 0;
    if (!isReportOn || reportQueue.length == 0) {
        reportQueue = [];
        return;
    }
    let next = reportQueue.shift();
    /* 排队期间被关掉开关 / 换房 / 通道断了：剩下的直接清空，不再往外发 */
    if (!LiveTool_Report_send(next.cid, next.type, next.reason, next.packetRid)) {
        reportQueue = [];
        return;
    }
    if (reportQueue.length > 0) {
        let wait = reportLastSentAt + LIVE_TOOL_REPORT_MIN_INTERVAL - Date.now();
        reportTimer = setTimeout(LiveTool_Report_drain, wait > 0 ? wait : LIVE_TOOL_REPORT_MIN_INTERVAL);
    }
}

/** 记住已提交的 cid：只用于同一房间内的去重。 ponytail: 上限 500 条直接清空，按量级够用；攒到内存问题再换 LRU。 */
function LiveTool_Report_markDone(cid) {
    let keys = Object.keys(reportDoneCids);
    if (keys.length >= 500) reportDoneCids = {};
    reportDoneCids[cid] = 1;
}

async function initPkg_LiveTool_Report_Handle(text) {
    if (isReportOn == false) {
        return;
    }
    if (getType(text) != "chatmsg") {
        return;
    }
    let uid = getStrMiddle(text, "uid@=", "/");
    if (uid == my_uid) {
        return;
    }
    let cid = getStrMiddle(text, "cid@=", "/");
    if (!cid || reportDoneCids.hasOwnProperty(cid)) {
        return;
    }
    let txt = getStrMiddle(text, "txt@=", "/");
    if (txt === false) {
        return;
    }
    let packetRid = getStrMiddle(text, "rid@=", "/");
    /* 规则按优先级从大到小挑：命中第一条最高优先级的就停（同优先级按添加先后）。
       排序结果按规则表缓存，规则增删时才重算，不必每条弹幕都排一次。 */
    let rules = LiveTool_Report_sortedRules();
    for (let i = 0; i < rules.length; i++) {
        if (LiveTool_keywordRuleHit(rules[i].key, txt) != true) {
            continue;
        }
        LiveTool_Report_submit(
            { cid: cid, type: rules[i].type, reason: rules[i].reason },
            packetRid
        );
        break;
    }
}

/** 规则表按优先级降序排好后的数组（同优先级保持添加先后）。 */
function LiveTool_Report_sortedRules() {
    let stamp = JSON.stringify(reportWordList);
    if (reportRuleCache.input === stamp) {
        return reportRuleCache.list;
    }
    let list = [];
    for (let key in reportWordList) {
        if (key == "" || !reportWordList.hasOwnProperty(key)) {
            continue;
        }
        let item = reportWordList[key] || {};
        list.push({
            key: key,
            type: item.type,
            reason: item.reason,
            priority: LiveTool_Report_number(item.priority),
            order: list.length
        });
    }
    list.sort(function (a, b) {
        if (a.priority != b.priority) return b.priority - a.priority;
        return a.order - b.order;
    });
    reportRuleCache.input = stamp;
    reportRuleCache.list = list;
    return list;
}
