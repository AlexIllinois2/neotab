# NeoTab

[English](README.en.md) · **中文**

一个浏览器新标签页扩展：**原生 HTML / CSS / JavaScript，零运行时、零构建**。

全站透明 + 高斯模糊、手机桌面式图标分页、可选的 WebDAV 同步。

> 本项目以源码形式提供，按下方「安装」从源码加载即可使用。

---

## 预览

| 桌面主界面 | 手机竖屏 | 设置页 · 桌面 | 设置页 · 手机竖屏 |
| --- | --- | --- | --- |
| ![桌面主界面](screenshots/00-desktop.png) | ![手机竖屏](screenshots/04-portrait.png) | ![设置页](screenshots/01-settings-desktop.png) | ![竖屏设置](screenshots/02-settings-portrait.png) |

WebDAV 同步面板见 [08-settings-webdav.png](screenshots/08-settings-webdav.png)，横屏设置页见 [03-settings-landscape.png](screenshots/03-settings-landscape.png)；其余截图见 [screenshots/](screenshots/) 目录。

## 功能

- 图标网格
- 手机桌面式交互
- 备份：导入导出 JSON
- WebDAV 同步（可选）：自动备份 / 启动拉取 / 云端列表恢复与删除

### WebDAV 同步（可选）

| | |
| --- | --- |
| 启用条件 | 填写服务地址后首次连接按需申请 `optional_host_permissions`，HTTP Basic 认证直连你自己的服务器（坚果云需在网页端「安全选项」生成应用密码，不能用登录密码） |
| 目录与文件 | `<地址>/neotab-backup/`：每次写 `neotab-<时间戳>.json`（手动）/ `neotab-auto-<时间戳>.json`（自动）。自动备份**保留最近 10 份**，手动备份永不清理 |
| 自动同步 | 任何数据变更后 **3 秒防抖**自动上传；打开新标签页时列出目录取最新的云端备份，有更新版本才应用到本地，用 `_time` 水位避免两台设备来回覆盖 |
| 面板 | 「保存配置 / 测试连接 / 备份到云端 / 云端备份列表（恢复、删除、刷新）」；恢复前二次确认，成功后刷新页面。401/403/跨域重定向有专门的错误提示 |

配置（服务器地址、用户名、应用密码、同步水位 `lastSync`）存在浏览器 `localStorage` 的 `webdavConfig` 键，只发往你填写的服务器。备份内容包含桌面、图标、分组、设置、便签与待办；**壁纸图片本身不上传**（它只存在本机 IndexedDB），但壁纸类型 / 预设 / 模糊度 / 遮罩会同步，换设备后需要重新选一次本地图片。

> 导入与云端恢复只接受本项目导出的备份文件（`format: "neotab"`）。

## 安装

需要支持 Manifest V3 的 Chromium 系浏览器（Chrome / Edge / Brave 等）；Firefox 的权限模型不同，暂未适配。

```bash
git clone https://github.com/AlexIllinois2/neotab.git
cd neotab
```

也可以从[仓库页面](https://github.com/AlexIllinois2/neotab)下载 ZIP 解压。

1. 打开 `chrome://extensions`，启用右上角「开发者模式」
2. 点「加载已解压的扩展程序」，选择仓库根目录
3. 新建标签页即可

也可以**不装扩展**直接预览：用任意静态服务器打开仓库根目录（例如 `python3 -m http.server 8000`），访问 `http://localhost:8000/newtab.html`；页面会自动降级为 `localStorage` + IndexedDB 存储。网页模式下拿不到浏览器 `_favicon` 缓存，但仍会自动请求站点自身的 favicon（受网络与站点配置影响，取不到就回退文字色块）；装成扩展后由浏览器本地缓存提供，更快也更完整。

## 隐私与权限

| 权限 | 用途 |
| --- | --- |
| `storage` | 保存配置、桌面、图标、便签 |
| `bookmarks` | 用户主动触发的「从书签批量导入」（添加图标对话框）和全局查找 |
| `unlimitedStorage` | 本地壁纸（压缩后存 IndexedDB，不会超过配额） |
| `optional_host_permissions`（`http://*/*`、`https://*/*`） | **默认不生效**。仅在「设置 → 同步」填写 WebDAV 地址并首次连接时，向该站点单独申请一次访问权，可在 `chrome://extensions` 里随时撤销 |

没有**固定生效**的 `host_permissions`、没有后台服务、没有内容脚本、没有账号、没有统计、不向任何内置服务器上传数据。壁纸来自本地上传或内置 SVG / CSS 渐变，搜索引擎只在用户提交搜索时跳转。

**关于网络请求**：默认开启「自动解析网站图标」时，页面会向你添加的站点自身请求 favicon（与浏览器加载该站图标等价），结果只缓存在本机 `localStorage`。第三方公共服务默认关闭。WebDAV 同步默认不配置、不发任何请求；填写地址后只与你自己那台服务器通信，用 HTTP Basic 发送用户名 / 应用密码。若希望严格零网络请求，在「设置 → 通用」关掉「自动解析网站图标」并保持「设置 → 同步」的地址为空即可。

## 目录

```
manifest.json          MV3 清单
newtab.html            页面骨架（静态 DOM，JS 只填充动态内容）
css/base.css           设计变量、透明 + 模糊梯度、通用控件、弹层
css/layout.css         手机桌面分页、图标网格、圆点、拖动态
css/settings.css       响应式设置面板
js/00-core.js          工具函数与事件总线
js/01-i18n.js          国际化层（运行时切换词典、DOM 模板重放、原生 chrome.i18n 回退）
js/05-icons.js         站点图标多级解析、缓存、失败回退
js/10-storage.js       chrome.storage / localStorage + IndexedDB 适配
js/20-state.js         状态模型、内置站点清单、备份解码
js/30-wallpaper.js     壁纸（上传即生效、模糊、遮罩）
js/40-grid.js          图标网格渲染、自适应计算、长按菜单与拖动排序
js/50-desks.js         横向分页、跟手滑动引擎、圆点、编辑模式
js/60-search.js        搜索栏、时钟、全局查找、便签
js/70-settings.js      设置面板（列数唯一可调）
js/80-dialogs.js       表单、右键菜单、文件夹、书签导入
js/85-webdav.js        WebDAV 备份与同步（独立实现：备份轮换、多设备拉取、内嵌设置面板）
js/90-app.js           启动与渲染协调
_locales/              界面词典（zh_CN / en，新增语言只需加一个目录）
assets/                自绘默认壁纸 SVG
icons/                 自绘 Logo（SVG + PNG）
tools/make-icons.py    由 SVG 重出 PNG（需 Pillow，仅改 Logo 时用）
build.py               打包脚本（输出 dist/；默认 Firefox XPI，加 crx / zip 出 Chrome 产物）
tools/smoke.py         可选的真浏览器冒烟测试（Python 3.10+、websockets、本机 Chrome）
screenshots/           界面截图
```

## 开发

没有 `npm install`，没有打包。改完刷新标签页即可生效。

```bash
python3 tools/smoke.py                 # 冒烟测试：58 项，含三种视口、网格铺满度、图标解析、长按拖动排序、WebDAV 同步与控制台零报错
python3 tools/smoke.py --shots screenshots  # 额外输出 6 张界面截图到 screenshots/
python3 tools/make-icons.py            # 仅在修改 icons/logo.svg 后重出 PNG
./build.py                             # 默认：出 Firefox XPI（dist/neotab-<ver>-firefox.xpi）并跑 AMO linter
./build.py crx                         # 追加 Chrome CRX3（dist/neotab-<ver>.crx，首次生成 .crx-key.pem 签名密钥）
./build.py zip                         # 追加 Chrome Web Store 用 ZIP（dist/neotab-<ver>.zip）；`crx zip` 可同时给
```

### 国际化

界面默认跟随浏览器语言（中文 / 英文），也可在「设置 → 通用 → 界面语言」中显式选择；该选择存于 `config.lang`，随备份导出和 WebDAV 同步到所有设备，选「跟随浏览器」即清空。网页预览模式另可用 `?lang=en` 临时覆盖。所有界面文案集中在 `_locales/<lang>/messages.json`，扩展与网页模式读取同一份词典，`chrome.i18n` 作为兜底；切换语言时静态 `__MSG_key__` 模板会就地重渲染。新增语言需添加 `_locales/<code>/messages.json`（翻译全部 key，保留 `$a$` 占位符）并在 `js/01-i18n.js` 的 `LANGUAGES` 中登记一行；RTL 语言会自动设置 `dir="rtl"`。默认书签等用户数据不随语言变化。

`tools/smoke.py` 用本机 Chrome 无头加载页面，检查无侧栏、三页分页、全局透明 + 模糊梯度、跟手滑动、长按菜单、长按 2 秒拖动排序（抬起放大、实时让位、松手落位、拖动不改壁纸）、网格铺满度与图标尺寸、自适应列数、设置页响应式、壁纸上传即生效、站点图标多级解析与缓存回退、备份导入和控制台错误。WebDAV 部分在页面内注入一个内存 WebDAV 服务器（不发真实请求），覆盖 Basic 认证、`MKCOL/PROPFIND/PUT/GET/DELETE`、目录缺失自动创建后重传、3 秒防抖自动上传、10 份轮换、启动拉取、401 诊断、竖屏自适应。它只是开发期工具，扩展运行不需要 Python。

## 反馈与贡献

发现问题或有功能建议，请在 [Issues](https://github.com/AlexIllinois2/neotab/issues) 提交；附上浏览器版本、复现步骤与截图会更利于定位。欢迎 Pull Request：改动 JS / CSS 后无需构建，刷新标签页即可验证；若调整了界面或交互，请一并更新 `screenshots/` 和本文档的对应说明。

提交前可本地跑一次冒烟测试（见「开发」）。项目没有 lint / 格式化配置，保持现有代码风格即可。

## 声明

本项目由作者独立设计与编写：界面、状态模型、存储层与图标解析均为原创实现，未引入任何第三方扩展的代码、商标、图标、字体或壁纸素材。仓库内自绘图标与壁纸的 SVG 源文件、生成脚本一并保留，可供核对。

本项目与任何第三方新标签页产品均无关联，未获其授权、认可或背书，也不代表其立场。仓库内全部文件按 MIT 许可证授权（见 [LICENSE](LICENSE)）。

若认为本仓库中某处内容涉及您的合法权益，请在 [Issues](https://github.com/AlexIllinois2/neotab/issues) 告知；我们会核实，并在确认后移除或更正。

## 许可

MIT，见 [LICENSE](LICENSE)。
