"use strict";

const path = require("node:path");

module.exports = {
    startup: path.join("启动区", "启动.md"),
    identity: path.join("用户", "用户关系网络", "用户身份表.json"),
    daily: path.join("办公区", "日常任务"),
    projects: path.join("办公区", "项目"),
    children: "子任务",
    inbox: path.join("办公区", "信箱"),
    meetings: "会议区",
    minutes: path.join("会议区", "会议纪要"),
    agents: "项目智能体"
};
