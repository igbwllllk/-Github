# 国漫电影分镜工作台网站发布框架

## 当前结构

- 仓库根目录的 `国漫电影分镜工作台_V10.1.html` 是当前工作台源文件。
- `site/index.html` 是网站登录界面预览，由 GitHub Pages 发布。
- Git tags 保留每次发布时的完整仓库状态。
- GitHub Releases 附带每次发布的工作台 HTML 和版本说明。

## 保存和发布版本

在 GitHub 仓库的 Actions 页面运行 `Save workbench version`，填写不重复的版本号和修改说明。工作流会把仓库根目录的当前 HTML 上传为 GitHub Release 资产，并为当前提交创建版本标签。

更新工作台时，先将新 HTML 更新到仓库根目录的 `国漫电影分镜工作台_V10.1.html` 并提交到 `main`，再运行保存版本工作流。每次只发布已提交到 `main` 的内容。

## 网站发布

`Deploy website` 工作流只把 `site/index.html` 发布到 GitHub Pages，不会把同目录中的工作台文件一并部署。首次启用时，在仓库 Settings → Pages → Build and deployment 中选择 GitHub Actions。

默认网址为 `https://igbwllllk.github.io/-Github/`。

## 登录阶段说明

当前登录页只提供界面预览，登录提交不可用，也不会校验或保存密码。GitHub Pages 是静态托管，登录页不能保护静态文件。工作台源文件仍在公开仓库中，任何人都能查看和下载。接入账号前，不要把它当作访问控制或数据安全措施。

后续接入真实登录时，需要将身份验证交给服务端或可信身份服务，并由服务端检查工作台访问权限。工作数据云端同步也需要单独的数据存储和权限规则。

## 仓库保护

在 Settings → Rules → Rulesets 中为 `main` 添加规则，要求通过 Pull Request 更新，并禁止强制推送和删除分支。将写入权限仅给维护者，给 GitHub 账号开启双重验证。公开仓库中的源文件和历史记录始终可被任何人查看和下载。
