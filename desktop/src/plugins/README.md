# 界面插件

随包内置的 `project-brain` 是独立的项目大脑适配插件（服务端代码位于仓库 `plugins/project-brain/`，桌面界面位于 `desktop/src/plugins/project-brain/`）；可在设置的「插件 → 界面插件」中关闭。它为文件管理器注册工具栏和面板两个扩展位置。

其他插件可放入由环境变量 `CC_HAHA_UI_PLUGINS_DIR` 指定的目录，每个插件一个子目录，重启应用后在设置中单独启用。应用不会自动加载打开的项目仓库中的插件。当前插件清单示例：

```json
{
  "id": "example.navigator",
  "name": "自定义导航",
  "contributions": [
    { "id": "panel", "slot": "navigator.panel", "file": "panel.html", "height": 160 },
    { "id": "toolbar", "slot": "navigator.toolbar", "file": "toolbar.html", "height": 36 }
  ]
}
```

`plugin.json` 和所引用的 HTML 放在同一目录。HTML 运行在限制权限的 iframe 中，可自行编写界面、样式和脚本。扩展位置支持多个插件；每项高度限制在 24–600 像素。插件默认关闭，启用后才运行。

HTML 可通过 `window.parent.postMessage` 调用宿主，消息结构为 `{type:'cc-haha.request', id:'请求编号', method:'方法', ...参数}`；返回 `{type:'cc-haha.response', id, result, error}`。当前方法：`context` 取得当前会话 ID 和工作目录；`reveal` 携带 `path` 在当前会话文件树定位；`session.messages` 获取当前会话消息；`session.changedFiles` 获取当前会话记录的修改文件。定位受会话工作区限制。插件被禁用或卸载后界面及其消息监听立即销毁。示例：

```html
<button id="go">定位任务</button>
<script>
  document.querySelector('#go').onclick = () => parent.postMessage({
    type: 'cc-haha.request', id: 'go-1', method: 'reveal', path: '项目大脑/用户/example/tasks'
  }, '*')
</script>
```

项目大脑插件的目录解析器和搜索器运行在服务端，不读取 Cursor 会话库；当前会话证据由 cc-haha 自身消息与修改记录提供。`session.messages` 与 `session.changedFiles` 接口属于所启用插件的能力，安装时应选择信任的插件。
