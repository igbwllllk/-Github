# 国漫电影分镜工作台网站发布框架

## 当前结构

- `site/workbench.html` 是当前工作台源文件。
- `releases/v10.1/workbench.html` 是初始版本归档。
- `site/index.html` 是 Cloudflare Worker 的实际登录页。
- `site/pages-preview.html` 是 GitHub Pages 的静态预览页。
- Git tags 保留每次发布时的完整仓库状态。
- GitHub Releases 附带每次发布的工作台 HTML 和版本说明。

## 保存和发布版本

在 GitHub 仓库的 Actions 页面运行 `Save workbench version`，填写不重复的版本号和修改说明。工作流会把 `site/workbench.html` 上传为 GitHub Release 资产，并为当前提交创建版本标签。

更新工作台时，将新 HTML 更新到 `site/workbench.html` 并提交到 `main`。Cloudflare 会部署 Worker，随后运行保存版本工作流生成 GitHub Release。每次只发布已提交到 `main` 的内容。

## GitHub Pages 预览

`Deploy website` 工作流只把 `site/pages-preview.html` 发布到 GitHub Pages，不会把工作台 HTML 一并部署。该网址只用于界面预览，GitHub Pages 本身不验证账号。

默认网址为 `https://igbwllllk.github.io/-Github/`。

## Cloudflare Worker 登录

`wrangler.jsonc` 和 `src/index.js` 定义了单账号 Worker。Cloudflare Workers 从 `site/` 提供静态资源，Worker 只在认证成功后提供工作台页面。登录凭据必须在 Cloudflare Worker 的 Variables and Secrets 中设置，不放进仓库。

在 Cloudflare Workers Git 部署页面填写以下值：

- Project name：`guoman-workbench`
- Build command：留空
- Deploy command：`npx wrangler deploy`
- Preview builds：暂时关闭
- Protect with Cloudflare Access：关闭。登录由 Worker 自己验证

首次部署后，在 Worker Settings → Variables and Secrets 中添加三个 Secret：`LOGIN_EMAIL`、`LOGIN_PASSWORD`、`SESSION_SECRET`。使用专门的新密码。`SESSION_SECRET` 使用随机长字符串。配置好 Secrets 后重新部署一次。之后每次推送 `main`，Cloudflare 会按 Wrangler 配置部署。

Worker 使用签名的 HttpOnly、Secure 会话 Cookie，默认有效期 8 小时。工作台内容仍保存在浏览器本地。GitHub 仓库公开，所以源代码和历史版本可被查看和下载。

## 仓库保护

在 Settings → Rules → Rulesets 中为 `main` 添加规则，要求通过 Pull Request 更新，并禁止强制推送和删除分支。将写入权限仅给维护者，给 GitHub 账号开启双重验证。公开仓库中的源文件和历史记录始终可被任何人查看和下载。
