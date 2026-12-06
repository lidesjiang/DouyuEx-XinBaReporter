const fs = require("fs");
const path = require("path");
const assert = require("assert");
let JSDOM;
try {
    JSDOM = require("jsdom").JSDOM;
} catch (e) {
    console.error("[测试] 缺少依赖 jsdom，请先执行：npm install");
    throw e;
}

/**
 * 自动举报（LiveTool/Report）回归。
 *
 * 线上链路只要断一环，用户侧就是「开关打开、规则配好，一条弹幕也没举报出去」，
 * 而插件不会有任何提示（斗鱼举报面板本身也不回执）。所以这里钉住四件事：
 *  ① 没开开关、没命中规则、自己发的弹幕 —— 一条都不许发；
 *  ② 命中的报文形状必须与举报面板 reportHandle 一致（字段名错一个服务端就当无效）；
 *  ③ 填了理由文本不许偷偷改类型位（面板 types[7]=128 是网络暴力，不是「其它位」）；
 *  ④ 举报通道没就绪 / 缺 cid / 同一条弹幕重复到达 —— 不许抛错，也不许重复提交。
 */
const SRC_DIR = process.env.LIVETOOL_SRC_DIR || path.join(__dirname, "..");
function readSrc(rel) {
    const full = path.join(SRC_DIR, rel);
    const text = fs.readFileSync(full, "utf8");
    assert.ok(text.length > 0, "源码读取为空: " + full);
    return text;
}

const LIVETOOL_SRC = readSrc("src/packages/LiveTool/LiveTool.js");
const EXUI_SRC = readSrc("src/packages/ExUI/ExUI.js");
const REPORT_SRC = readSrc("src/packages/LiveTool/Report/Report.js");

const COMMON_SRC = readSrc("src/common.js");
const G_START = COMMON_SRC.indexOf("function getStrMiddle(str, before, after) {");
assert.ok(G_START !== -1, "未能从 src/common.js 定位 getStrMiddle");
const G_END = COMMON_SRC.indexOf("\n}", G_START);
const GET_STR_MIDDLE_SRC = COMMON_SRC.slice(G_START, G_END + 2);
assert.ok(
    GET_STR_MIDDLE_SRC.indexOf("return m ? m[1] : false;") !== -1,
    "getStrMiddle 抽取结果异常，可能是 common.js 结构变了"
);

function chatmsg(txt, nick, uid, cid, roomid) {
    return "type@=chatmsg/rid@=" + (roomid || "9999") + "/uid@=" + (uid || "88888") +
        "/nn@=" + (nick || "路人甲") + "/txt@=" + txt +
        "/cid@=" + (cid || "22270eb0a8f84a1d8c6e070000000000") + "/level@=12/";
}

/** 页面侧的假 GS 通道：记录每一次 send 的报文 */
function makeSandbox(opts) {
    opts = opts || {};
    const dom = new JSDOM("<!DOCTYPE html><html><body></body></html>", { url: "https://www.douyu.com/9999" });
    const win = dom.window;
    const sentReports = [];
    const warnings = [];
    const messages = [];

    const pageWin = {
        socketProxy: opts.noChannel
            ? {}
            : { socket: { GS: { send: function (packet) { sentReports.push(packet); } } } }
    };

    const quietConsole = { log: function () {}, warn: function () {}, error: function () {} };
    const factory = new Function(
        "window", "document", "localStorage", "console",
        "ExGuard_warn", "showMessage", "rid", "my_uid", "exPageWindow", "ExUI", "MutationObserver",
        GET_STR_MIDDLE_SRC + "\n" + LIVETOOL_SRC + "\n" + REPORT_SRC + `
        return {
            handle: initPkg_LiveTool_Report_Handle,
            send: LiveTool_Report_send,
            setOn: function (on) { isReportOn = !!on; },
            setRules: function (rules) { reportWordList = rules || {}; },
            resetDone: function () { reportDoneCids = {}; },
            getDone: function () { return reportDoneCids; },
            sortedRules: LiveTool_Report_sortedRules,
            setMinInterval: function (ms) { LIVE_TOOL_REPORT_MIN_INTERVAL = ms; },
            getMinInterval: function () { return LIVE_TOOL_REPORT_MIN_INTERVAL; },
            intervalOf: LiveTool_Report_interval,
            typeBits: LiveTool_Report_typeBits,
            getQueue: function () { return reportQueue; },
            getLastSentAt: function () { return reportLastSentAt; },
            watchResult: LiveTool_Report_watchResult,
            suppress: LiveTool_Report_suppressResult
        };
        `
    );

    const ExUIStub = new Function("document", EXUI_SRC + "\nreturn ExUI;")(win.document);

    const api = factory(
        win, win.document, win.localStorage, quietConsole,
        function (tag, message) { warnings.push(String(tag) + ": " + String(message)); },
        function (msg) { messages.push(String(msg)); },
        opts.rid || "9999",
        opts.myUid || "546932591",
        function () { return pageWin; },
        ExUIStub,
        win.MutationObserver
    );

    /* 老用例默认不限速（间隔 0），限速行为由 ⑦ 单独用 minInterval 打开 */
    api.setMinInterval(opts.minInterval === undefined ? 0 : opts.minInterval);
    return { dom, win, api, sentReports, warnings, messages };
}

function waitTick() { return new Promise(function (r) { setTimeout(r, 0); }); }

/* ① 未开启开关：命中规则也不发送 */
async function testSwitchOff() {
    console.log("=== ① 开关未开启时一条都不许发 ===");
    const { dom, api, sentReports } = makeSandbox();
    api.setRules({ "广告": { type: "1", reason: "" } });
    await api.handle(chatmsg("加微信看广告", "刷屏号"));
    assert.deepStrictEqual(sentReports, [], "未开启开关却发送了举报: " + JSON.stringify(sentReports));
    console.log("✓ ① 通过: 开关关闭时 0 次提交");
    dom.window.close();
}

/* ② 命中：报文形状与举报面板一致，且理由并入 128 位 */
async function testHitPacket() {
    console.log("=== ② 命中关键词：报文形状与举报面板 reportHandle 一致 ===");
    const { dom, api, sentReports } = makeSandbox();
    api.setOn(true);
    api.setRules({ "广告": { type: "1", reason: "" } });
    await api.handle(chatmsg("加微信看广告", "刷屏号", "264366275", "abc123", "475252"));

    assert.strictEqual(sentReports.length, 1, "命中规则必须提交一次，实际 " + sentReports.length);
    const p = sentReports[0];
    assert.strictEqual(p.type, "chatmsgrep", "报文 type 必须是 chatmsgrep");
    assert.strictEqual(p.rept, 0, "rept 必须是 0（面板原样）");
    assert.strictEqual(p.subt, 1, "只选「垃圾广告营销」时 subt 应为 1");
    assert.strictEqual(p.otres, "", "没填理由时 otres 必须是空串");
    assert.strictEqual(p.chatmsgid, "abc123", "chatmsgid 必须取自报文的 cid");
    assert.strictEqual(p.rid, "475252", "rid 必须取自报文自己的房间号");
    assert.strictEqual(p.suid, "", "报文没有 rel 字段，suid 留空");
    assert.strictEqual(p.pid, "", "报文没有 pid 字段，pid 留空");

    // 填了理由：类型位必须原样是选中的那一位，不许被理由文字改成网络暴力
    api.resetDone();
    api.setRules({ "广告": { type: "2", reason: "刷屏引流" } });
    await api.handle(chatmsg("加微信看广告", "刷屏号", "264366275", "def456"));
    assert.strictEqual(sentReports.length, 2);
    assert.strictEqual(sentReports[1].subt, 2, "填了理由不许改类型位（128 是网络暴力），实际 " + sentReports[1].subt);
    assert.strictEqual(sentReports[1].otres, "刷屏引流", "理由文字必须原样带上");

    console.log("✓ ② 通过: 字段名/位掩码原样、理由只进 otres");
    dom.window.close();
}

/* ③ 同一条弹幕重复到达只提交一次；自己发的不举报 */
async function testDedupeAndSelf() {
    console.log("=== ③ 同 cid 只提交一次；自己的弹幕不举报 ===");
    const { dom, api, sentReports } = makeSandbox();
    api.setOn(true);
    api.setRules({ "广告": { type: "1", reason: "" } });

    const pkt = chatmsg("广告刷屏", "刷屏号", "264366275", "samecid");
    await api.handle(pkt);
    await api.handle(pkt);
    await api.handle(chatmsg("广告刷屏", "刷屏号", "264366275", "samecid"));
    assert.strictEqual(sentReports.length, 1, "同一条弹幕（同 cid）只应提交一次，实际 " + sentReports.length);

    await api.handle(chatmsg("广告刷屏", "我自己", "546932591", "othercid"));
    assert.strictEqual(sentReports.length, 1, "自己发的弹幕不该被举报");

    console.log("✓ ③ 通过: cid 去重与「不算自己」都生效");
    dom.window.close();
}

/* ④ 通道缺失 / 缺 cid / 非 chatmsg：不抛错、不发送、留告警 */
async function testGuards() {
    console.log("=== ④ 举报通道没就绪 / 报文残缺时不得抛错 ===");
    const { dom, api, sentReports, warnings } = makeSandbox({ noChannel: true });
    api.setOn(true);
    api.setRules({ "广告": { type: "1", reason: "" } });

    await assert.doesNotReject(
        Promise.resolve().then(function () { return api.handle(chatmsg("广告刷屏", "刷屏号")); }),
        "通道没就绪时处理器抛错（会变成一条无人接的 rejection）"
    );
    assert.deepStrictEqual(sentReports, [], "通道没就绪不许假装提交成功");
    assert.ok(
        warnings.some(function (w) { return w.indexOf("自动举报") !== -1; }),
        "通道缺失必须留告警线索: " + JSON.stringify(warnings)
    );

    // 缺 cid 的报文
    await assert.doesNotReject(
        Promise.resolve().then(function () { return api.handle("type@=chatmsg/rid@=9999/uid@=1/nn@=甲/txt@=广告/level@=1/"); })
    );
    // 非 chatmsg（例如 uenter）
    await assert.doesNotReject(
        Promise.resolve().then(function () { return api.handle("type@=uenter/rid@=9999/uid@=1/nn@=甲/"); })
    );
    assert.deepStrictEqual(sentReports, [], "残缺报文不该被提交");
    console.log("✓ ④ 通过: 三种异常路径都不抛错、不发送");
    dom.window.close();
}

/* ⑤ 面板 DOM：抽屉挂进 .livetool，添加/删除规则写进 ExSave_Report */
function testPanelWiring() {
    console.log("=== ⑤ 面板：抽屉插入、规则增删与存储键 ===");
    const dom = new JSDOM("<!DOCTYPE html><html><body><div class='livetool miuix-modal'><div class='miuix-modal__body'></div></div></body></html>", { url: "https://www.douyu.com/9999" });
    const win = dom.window;
    const warnings = [];
    const pageWin = { socketProxy: { socket: { GS: { send: function () {} } } } };

    const factory = new Function(
        "window", "document", "localStorage", "console",
        "ExGuard_warn", "showMessage", "rid", "my_uid", "exPageWindow", "ExUI", "Option",
        GET_STR_MIDDLE_SRC + "\n" + LIVETOOL_SRC + "\n" + REPORT_SRC + `
        return {
            init: initPkg_LiveTool_Report,
            getRules: function () { return reportWordList; },
            isOn: function () { return isReportOn; },
            getMinInterval: function () { return LIVE_TOOL_REPORT_MIN_INTERVAL; },
            intervalOf: LiveTool_Report_interval,
            typeBits: LiveTool_Report_typeBits,
            chipBits: LiveTool_Report_chipBits,
            setChips: LiveTool_Report_setTypeChips,
            addChip: LiveTool_Report_addTypeChip,
        };
        `
    );
    const ExUIStub = new Function("document", EXUI_SRC + "\nreturn ExUI;")(win.document);
    const api = factory(
        win, win.document, win.localStorage, { log: function () {}, warn: function () {}, error: function () {} },
        function (tag, message) { warnings.push(String(tag) + ": " + String(message)); },
        function () {},
        "9999", "546932591",
        function () { return pageWin; },
        ExUIStub,
        win.Option
    );

    api.init();
    const cell = win.document.querySelector(".livetool .ui-cell");
    assert.ok(cell, "自动举报单元格必须插入 .livetool 容器");
    const panel = win.document.getElementsByClassName("report__panel")[0];
    assert.ok(panel, "抽屉面板 report__panel 必须存在");
    assert.ok(win.document.getElementById("report__switch"), "开关控件必须存在");
    const typeEl = win.document.getElementById("report__type");
    const typesEl = win.document.getElementById("report__types");
    assert.ok(typeEl, "举报类型下拉必须存在");
    assert.ok(typesEl, "举报类型标签容器必须存在");
    assert.strictEqual(typeEl.options.length, 7,
        "下拉应是 6 个类型 + 1 个占位项（第 7 个「其它」位只在填理由时并入）");
    assert.strictEqual(typesEl.querySelectorAll(".report__type-chip").length, 1,
        "默认应落一个「垃圾广告营销」标签");

    // 递增选择：再挑一个就多一个标签，选完下拉跳回占位项
    typeEl.selectedIndex = 2;
    typeEl.dispatchEvent(new win.Event("change"));
    assert.strictEqual(typesEl.querySelectorAll(".report__type-chip").length, 2,
        "再选一个类型必须追加一个标签");
    assert.strictEqual(typeEl.selectedIndex, 0, "选完必须跳回占位项，否则选不了同一个类型第二次");
    assert.strictEqual(api.chipBits(typesEl), 3, "两个标签必须按位或合成 3");

    // 点标签即删除
    typesEl.querySelectorAll(".report__type-chip")[1].click();
    assert.strictEqual(api.chipBits(typesEl), 1, "点掉的标签不许再计入掩码");

    assert.strictEqual(api.typeBits("4"), 4, "旧规则的单个位必须照旧可吃");
    assert.strictEqual(api.typeBits("1,8"), 9, "逗号写法也要能合成");
    assert.strictEqual(api.typeBits(""), 1, "空值回落到垃圾广告营销");

    // 重新选回「侮辱谩骂」，让后面的规则断言拿到 1|2=3
    api.addChip(typesEl, 2);
    assert.strictEqual(api.chipBits(typesEl), 3, "补回标签后掩码应回到 3");

    // 加规则
    win.document.getElementById("report__word").value = "广告";
    win.document.getElementById("report__reason").value = "刷屏";
    win.document.getElementById("report__priority").value = "7";
    win.document.getElementById("report__add").click();
    assert.deepStrictEqual(api.getRules()["广告"], { type: "3", reason: "刷屏", priority: 7 },
        "规则必须带合并后的类型掩码、理由与优先级入表");
    const stored = JSON.parse(win.localStorage.getItem("ExSave_Report"));
    assert.deepStrictEqual(stored["广告"], { type: "3", reason: "刷屏", priority: 7 },
        "规则必须写进 ExSave_Report");

    /* 改规则重新填：优先级要能回读出来 */
    win.document.getElementById("report__select").selectedIndex = 0;
    win.document.getElementById("report__select").onclick();
    assert.strictEqual(win.document.getElementById("report__priority").value, "7", "选中已有规则时优先级必须回填");
    assert.strictEqual(api.chipBits(win.document.getElementById("report__types")), 3,
        "选中已有规则时类型标签必须按掩码回填");

    // 开开关 → 写 ExSave_isReport 的 rooms
    const sw = win.document.getElementById("report__switch");
    /* 真实浏览器里点击会先翻转 checked 再派发 click，处理器读的正是翻转后的值 */
    sw.click();
    const rooms = JSON.parse(win.localStorage.getItem("ExSave_isReport")).rooms;
    assert.ok(rooms.indexOf("9999") !== -1, "开启后当前房间必须记进 ExSave_isReport");

    // 最小间隔：面板可改，写 ExSave_ReportInterval，越界按上下限收敛
    const iv = win.document.getElementById("report__interval");
    assert.strictEqual(iv.value, "1", "默认间隔应为 1 秒，实际 " + JSON.stringify(iv.value));
    iv.value = "3";
    iv.dispatchEvent(new win.Event("change"));
    assert.strictEqual(api.getMinInterval(), 3000, "改成 3 秒后运行中的间隔必须同步");
    assert.strictEqual(win.localStorage.getItem("ExSave_ReportInterval"), "3000", "间隔必须写进 ExSave_ReportInterval");
    iv.value = "99";
    iv.dispatchEvent(new win.Event("change"));
    assert.strictEqual(api.getMinInterval(), 10000, "超过上限必须截到 10 秒");
    assert.strictEqual(iv.value, "10", "越界后输入框要回显收敛后的值");
    assert.strictEqual(api.intervalOf("abc"), 1000, "非数字回落到默认 1 秒");

    // 删规则
    const sel = win.document.getElementById("report__select");
    assert.strictEqual(sel.options.length, 1, "添加后下拉应有一条规则");
    win.document.getElementById("report__del").click();
    assert.strictEqual(sel.options.length, 0, "删除后下拉应清空该条");
    assert.deepStrictEqual(api.getRules(), {}, "删除后规则表应为空");

    console.log("✓ ⑤ 通过: 抽屉插入、规则增删、两个存键都正确");
    dom.window.close();
}

/* ⑥ 规则优先级：优先级高的先匹配，同优先级按添加先后 */
async function testPriority() {
    console.log("=== ⑥ 规则优先级：高优先级先命中 ===");
    const { dom, api, sentReports } = makeSandbox();
    api.setOn(true);
    /* 普通词的添加顺序就是键顺序：低优先级（默认 0）在前，高优先级在后 */
    api.setRules({
        "广告": { type: "1", reason: "", priority: 0 },
        "加微信": { type: "2", reason: "", priority: 9 }
    });
    const ordered = api.sortedRules();
    assert.deepStrictEqual(ordered.map(function (r) { return r.key; }), ["加微信", "广告"],
        "规则必须按优先级降序排，实际 " + JSON.stringify(ordered.map(function (r) { return r.key; })));

    await api.handle(chatmsg("加微信看广告", "刷屏号", "264366275", "pid1"));
    assert.strictEqual(sentReports.length, 1, "命中多条规则时只提交一次，实际 " + sentReports.length);
    assert.strictEqual(sentReports[0].subt, 2, "必须采用优先级更高的规则类型 2，实际 " + sentReports[0].subt);

    /* 同优先级时保持添加先后：广告在前，仍然先命中广告（类型 1） */
    api.resetDone();
    api.setRules({
        "广告": { type: "1", reason: "", priority: 5 },
        "加微信": { type: "2", reason: "", priority: 5 }
    });
    await api.handle(chatmsg("加微信看广告", "刷屏号", "264366275", "pid2"));
    assert.strictEqual(sentReports[sentReports.length - 1].subt, 1, "同优先级必须按添加先后取第一条");

    /* 旧规则没有 priority 字段：按 0 处理，不得报错 */
    api.setRules({ "加微信": { type: "2", reason: "" }, "广告": { type: "1", reason: "", priority: 3 } });
    assert.deepStrictEqual(api.sortedRules().map(function (r) { return r.key; }), ["广告", "加微信"],
        "缺省 priority 必须按 0 处理");

    console.log("✓ ⑥ 通过: 优先级降序 + 同优先级保持添加先后 + 缺省 0");
    dom.window.close();
}

/* ⑦ 最小发送间隔：间隔内命中的先排队，到点再发；同 cid 不会重复入队 */
async function testMinInterval() {
    console.log("=== ⑦ 最小发送间隔：连发命中不会挤在一起 ===");
    const { dom, api, sentReports } = makeSandbox({ minInterval: 60 });
    api.setOn(true);
    api.setRules({ "广告": { type: "1", reason: "" } });

    await api.handle(chatmsg("广告一", "甲", "264366275", "c1"));
    await api.handle(chatmsg("广告二", "甲", "264366275", "c2"));
    const queued = api.getQueue();
    assert.strictEqual(sentReports.length, 1, "第一条立即发送，第二条必须排队，实际已发 " + sentReports.length);
    assert.strictEqual(queued.length, 1, "排队长度应为 1，实际 " + queued.length);
    assert.strictEqual(queued[0].cid, "c2", "排队里的应是第二条弹幕");

    /* 排队中的同一条弹幕再次到达：不许入队两遍 */
    await api.handle(chatmsg("广告二", "甲", "264366275", "c2"));
    assert.strictEqual(api.getQueue().length, 1, "排队中的 cid 重复到达不许再入队");

    await waitInterval(api, 80);
    await waitInterval(api, 0);
    assert.strictEqual(sentReports.length, 2, "间隔到点后队列必须放出，实际已发 " + sentReports.length);
    assert.strictEqual(sentReports[1].chatmsgid, "c2", "放出的应是排队的第二条");

    console.log("✓ ⑦ 通过: 最小间隔生效，队列与去重都正确");
    dom.window.close();
}

/* ⑧ 多类型规则：规则里放位掩码，报文 subt 必须原样是那个掩码；填了理由再并 128 */
async function testMultiTypeBits() {
    console.log("=== ⑧ 多选类型：规则掩码必须原样进 subt ===");
    const { dom, api, sentReports } = makeSandbox();
    api.setOn(true);
    api.setRules({ "广告": { type: "3", reason: "" } });
    await api.handle(chatmsg("加微信看广告", "刷屏号", "264366275", "multi1"));

    assert.strictEqual(sentReports.length, 1, "多类型规则也必须提交一次");
    assert.strictEqual(sentReports[0].subt, 3, "选了两项（1|2）时 subt 必须是 3，实际 " + sentReports[0].subt);

    api.resetDone();
    api.setRules({ "广告": { type: "3", reason: "刷屏引流" } });
    await api.handle(chatmsg("加微信看广告", "刷屏号", "264366275", "multi2"));
    assert.strictEqual(sentReports.length, 2);
    assert.strictEqual(sentReports[1].subt, 3,
        "多类型 + 理由也必须只是 3，不许被理由改成网络暴力，实际 " + sentReports[1].subt);
    assert.strictEqual(sentReports[1].otres, "刷屏引流", "理由文字必须原样带上");

    /* 网络暴力：面板里是 types[7]=128；32 是面板没用的空位，旧规则里存 32 按旧含义迁到 128 */
    api.resetDone();
    api.setRules({ "广告": { type: "128", reason: "" } });
    await api.handle(chatmsg("加微信看广告", "刷屏号", "264366275", "multi3"));
    assert.strictEqual(sentReports[2].subt, 128, "网络暴力必须是 128，实际 " + sentReports[2].subt);
    assert.strictEqual(api.typeBits("32"), 128, "旧规则的 32 必须迁到网络的 128，实际 " + api.typeBits("32"));

    console.log("✓ ⑧ 通过: 多选掩码原样进 subt、理由不改类型位、网络暴力=128");
    dom.window.close();
}

/* ⑨ 举报成功弹窗：页面那块居中大弹窗必须被摘掉，改成左下角通知；别的弹窗不许误伤 */
async function testReportResultDialog() {
    console.log("=== ⑨ 举报成功弹窗换成左下角通知 ===");
    const { dom, win, api, messages } = makeSandbox();
    api.watchResult();

    const portal = win.document.createElement("div");
    portal.innerHTML =
        '<div class="dy-Modal-mask"></div>' +
        '<div class="dy-Modal-wrap"><div class="dy-Modal"><div class="dy-Modal-body">' +
        '<div class="UserCardReportResult"><p class="UserCardReportResult-msg">您已成功举报！</p></div>' +
        "</div></div></div>";
    win.document.body.appendChild(portal);
    await waitTick();
    await waitTick();

    const portalEl = win.document.querySelector(".dy-Modal-wrap").parentNode;
    assert.strictEqual(portalEl.getAttribute("data-douyuex-suppressed"), "1",
        "成功弹窗的容器必须被标成已处理，否则它会一直挡在页面中间等人点确定");
    assert.strictEqual(portalEl.style.display, "none",
        "成功弹窗（连遮罩一起）必须藏起来 —— 只隐藏不删节点，页面的 React 卸载才不会报错");
    assert.strictEqual(messages.length, 1,
        "必须补且只补一条通知，实际 " + JSON.stringify(messages));
    assert.ok(messages[0].indexOf("成功举报") !== -1,
        "通知内容必须是举报结果，实际 " + messages[0]);

    /* 同一次渲染又来一条 mutation 记录（React 分批提交很常见）：不许再补第二条通知 */
    assert.strictEqual(api.suppress(win.document.querySelector(".UserCardReportResult")), false,
        "已处理过的弹窗再次出现不许重复处理");
    assert.strictEqual(messages.length, 1, "已处理过的弹窗不许重复补通知");

    /* 不相干的弹窗（没有成功结果块）不许被摘 */
    const other = win.document.createElement("div");
    other.className = "dy-Modal-wrap";
    other.innerHTML = '<div class="dy-Modal-body"><p>普通提示</p></div>';
    win.document.body.appendChild(other);
    await waitTick();
    assert.strictEqual(win.document.querySelectorAll(".dy-Modal-wrap").length, 2,
        "非举报结果的弹窗必须原样保留");
    assert.strictEqual(other.style.display, "", "不相干的弹窗不许被藏起来");
    assert.strictEqual(messages.length, 1, "没命中时不许补通知");

    console.log("✓ ⑨ 通过: 成功弹窗连遮罩一起隐藏、其它弹窗不受影响、通知只发一条");
    dom.window.close();
}

function waitInterval(api, ms) {
    return new Promise(function (resolve) {
        setTimeout(resolve, ms === undefined ? LIVE_TEST_INTERVAL_WAIT : ms);
    });
}
const LIVE_TEST_INTERVAL_WAIT = 120;

(async function main() {
    await testSwitchOff();
    await testHitPacket();
    await testDedupeAndSelf();
    await testGuards();
    testPanelWiring();
    await testPriority();
    await testMinInterval();
    await testMultiTypeBits();
    await testReportResultDialog();
    console.log("=== 自动举报回归 100% 通过 ===");
})().catch(function (e) {
    console.error("测试失败:", e && e.stack ? e.stack : e);
    process.exit(1);
});
