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
 *  ③ 填了理由文本时类型位要多带上 128（面板 types[7]，否则理由会被丢弃）；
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
        "ExGuard_warn", "showMessage", "rid", "my_uid", "exPageWindow", "ExUI",
        GET_STR_MIDDLE_SRC + "\n" + LIVETOOL_SRC + "\n" + REPORT_SRC + `
        return {
            handle: initPkg_LiveTool_Report_Handle,
            send: LiveTool_Report_send,
            setOn: function (on) { isReportOn = !!on; },
            setRules: function (rules) { reportWordList = rules || {}; },
            resetDone: function () { reportDoneCids = {}; },
            getDone: function () { return reportDoneCids; }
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
        ExUIStub
    );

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

    // 填了理由：类型位并上 128（面板 types[7]）
    api.resetDone();
    api.setRules({ "广告": { type: "2", reason: "刷屏引流" } });
    await api.handle(chatmsg("加微信看广告", "刷屏号", "264366275", "def456"));
    assert.strictEqual(sentReports.length, 2);
    assert.strictEqual(sentReports[1].subt, 2 | 128, "填了理由必须并上 128 位，实际 " + sentReports[1].subt);
    assert.strictEqual(sentReports[1].otres, "刷屏引流", "理由文字必须原样带上");

    console.log("✓ ② 通过: 字段名/位掩码/理由 128 位均与面板一致");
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
            isOn: function () { return isReportOn; }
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
    assert.ok(win.document.getElementById("report__type"), "举报类型下拉必须存在");
    assert.strictEqual(win.document.getElementById("report__type").options.length, 6,
        "举报类型应列出面板的 6 个可选类型（第 7 个是「其它」位，只在填理由时并入）");

    // 加规则
    win.document.getElementById("report__word").value = "广告";
    win.document.getElementById("report__reason").value = "刷屏";
    win.document.getElementById("report__add").click();
    assert.deepStrictEqual(api.getRules()["广告"], { type: "1", reason: "刷屏" }, "规则必须带类型与理由入表");
    const stored = JSON.parse(win.localStorage.getItem("ExSave_Report"));
    assert.deepStrictEqual(stored["广告"], { type: "1", reason: "刷屏" }, "规则必须写进 ExSave_Report");

    // 开开关 → 写 ExSave_isReport 的 rooms
    const sw = win.document.getElementById("report__switch");
    /* 真实浏览器里点击会先翻转 checked 再派发 click，处理器读的正是翻转后的值 */
    sw.click();
    const rooms = JSON.parse(win.localStorage.getItem("ExSave_isReport")).rooms;
    assert.ok(rooms.indexOf("9999") !== -1, "开启后当前房间必须记进 ExSave_isReport");

    // 删规则
    const sel = win.document.getElementById("report__select");
    assert.strictEqual(sel.options.length, 1, "添加后下拉应有一条规则");
    win.document.getElementById("report__del").click();
    assert.strictEqual(sel.options.length, 0, "删除后下拉应清空该条");
    assert.deepStrictEqual(api.getRules(), {}, "删除后规则表应为空");

    console.log("✓ ⑤ 通过: 抽屉插入、规则增删、两个存键都正确");
    dom.window.close();
}

(async function main() {
    await testSwitchOff();
    await testHitPacket();
    await testDedupeAndSelf();
    await testGuards();
    testPanelWiring();
    console.log("=== 自动举报回归 100% 通过 ===");
})().catch(function (e) {
    console.error("测试失败:", e && e.stack ? e.stack : e);
    process.exit(1);
});
