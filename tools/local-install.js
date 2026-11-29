#!/usr/bin/env node
/* 一键本地安装：起一个临时静态服务托管 DouyuEx_RL.user.js → 弹出浏览器到安装页 → 下载完成后自动退出。
 *
 * 用途：真机验收时不用手动 node 起服务、也不用手敲 127.0.0.1 地址。
 * 用法：双击仓库根目录的 local-install.cmd（或 node tools/local-install.js）。
 * 加 --no-open 只起服务不弹浏览器（给自动化测试用）。
 *
 * ponytail: 端口交给系统分配（listen 0），省掉找空闲端口的整段代码；托管副本不注入
 * @updateURL/@downloadURL —— 构建产物本来就没有，这里也不改写，符合「本地安装包不带更新源」的约定。
 */

const http = require("http");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const REPO_ROOT = path.resolve(__dirname, "..");
const FILE_NAME = "DouyuEx_RL.user.js";
const FILE_PATH = path.join(REPO_ROOT, FILE_NAME);
/* 下载完成后多留这么久再关服务：够浏览器和篡改猴把安装流程走完 */
const AUTO_EXIT_MS = 10000;

if (!fs.existsSync(FILE_PATH)) {
    console.error("[安装] 找不到 " + FILE_PATH);
    console.error("[安装] 先在本目录跑 npm run build 生成产物，再重试。");
    process.exit(1);
}

let downloaded = false;
let exitTimer = 0;

const server = http.createServer(function (req, res) {
    let rel = req.url.split("?")[0];
    if (rel === "/" || rel === "") rel = "/" + FILE_NAME;
    if (rel !== "/" + FILE_NAME) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("404: 只托管 " + FILE_NAME);
        return;
    }
    fs.readFile(FILE_PATH, function (err, data) {
        if (err) {
            res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("读取产物失败: " + err.message);
            return;
        }
        res.writeHead(200, {
            "Content-Type": "application/javascript; charset=utf-8",
            "Content-Length": data.length,
            "Cache-Control": "no-store"
        });
        res.end(data);
        if (!downloaded) {
            downloaded = true;
            console.log("[安装] 产物已下发，篡改猴确认安装后 " + AUTO_EXIT_MS / 1000 + " 秒自动关闭服务。");
            exitTimer = setTimeout(function () {
                console.log("[安装] 服务已关闭。");
                server.close();
                process.exit(0);
            }, AUTO_EXIT_MS);
        }
    });
});

server.on("error", function (err) {
    console.error("[安装] 服务启动失败: " + err.message);
    process.exit(1);
});

server.listen(0, "127.0.0.1", function () {
    const port = server.address().port;
    const url = "http://127.0.0.1:" + port + "/" + FILE_NAME;
    console.log("[安装] 安装地址: " + url);
    console.log("[安装] 浏览器打开后点篡改猴的「安装/更新」即可；装好这个窗口会自己关。");
    if (process.argv.indexOf("--no-open") === -1) {
        /* Windows 走 cmd start，让系统用默认浏览器打开，不猜 Edge 路径 */
        spawn("cmd", ["/c", "start", "", url], { stdio: "ignore", detached: true }).unref();
    }
});

process.on("SIGINT", function () {
    if (exitTimer) clearTimeout(exitTimer);
    console.log("\n[安装] 已手动中止，服务关闭。");
    server.close();
    process.exit(0);
});
