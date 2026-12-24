# 国漫电影分镜工作台网站发布框架

## 当前结构

- `site/workbench.html` 是当前工作台源文件。
- `releases/v10.1/workbench.html` 是初始版本归档。
- `site/index.html` 是 Cloudflare Worker 的实际登录页。
- `site/pages-preview.html` 是 GitHub Pages 的静态预览页。
- Git tags 保留每次发布时的完整仓库状态。
- GitHub Releases 附带每次发布的工作台 HTML 和版本说明。

## 工作总则与留版步骤

先读 AGENTS.md。VERSION 记录当前编号，旧版标题 V10.1.0 对应 releases/v10.1 和提交 e0f665a。每次修改或部署都先递增末位。禁止覆盖旧版，禁止用旧号重发。

1. 先核对原稿，备份升级记录及整站。将上一版复制到新的编号文件，在新文件内更新标题和 data-version 标记，完成本次改动。仅部署也要新建编号。
2. 在仓库根目录执行下列命令。示例中的 10.1.2 换成本次新编号。

       node version.mjs new "../国漫电影分镜工作台_V10.1.2.html" "本次修改说明"
       node version.mjs check

   若上一版仅在本地归档，并且已确认与本次合并发布，在 HTML 路径之后、说明之前加 `--include-local`。新清单的 `basedOn` 记录本地基线，`previous` 沿用该基线清单中的上一发布版。推送前用 `node version.mjs check 上一发布版号` 核对远程 main 的 VERSION。已推送的版本仍用常规命令。

3. 核对 releases 下的新快照、清单和 site 发布副本。一个编号对应一次 main 推送，提交说明带编号。Cloudflare 自动构建时检查文件与归档是否一致。GitHub Actions 自动创建同号标签和 Release。Save workbench version 手动入口可补发缺失的归档。
4. 验证正式网址，记录登录页版号与 Cloudflare ID、Pages 运行编号和发布结果。Release 表示归档完成，部署状态单独核对。控制台直接重试不经过本地编号脚本，必须按总则先建新版。若必须恢复旧版，从对应标签取回业务文件，使用下一编号打包，保留当前版本管理流程。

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

Worker 使用签名的 HttpOnly、Secure 会话 Cookie。每次登录从成功时刻起固定有效 7 天（604800 秒），查看页面或调用会话接口不会续期。到期后服务端 `/api/session` 返回 401，Cookie 失效；工作台已打开的标签页也会在到期、休眠恢复、重新聚焦或从浏览器返回缓存恢复时跳回登录页，必须重新输入账号和密码。工作台内容仍保存在浏览器本地。GitHub 仓库公开，所以源代码和历史版本可被查看和下载。

在线人数由 `wrangler.jsonc` 绑定的 Durable Object `ONLINE_PRESENCE` 统计。Worker 按 `CF-Connecting-IP` 提取 IP，只把 SHA-256 指纹和最近交互时间写入单一 `global` 实例；每次记录先删除一小时前的数据，再返回当前去重数量。登录页、工作台、登录与会话接口以及 `/api/presence` 都算一次交互。工作台右上角显示“在线人数：X人”，打开期间每 60 秒请求一次 `/api/presence`，并在恢复、聚焦或重新可见时刷新。该功能使用 Workers 自带的 Durable Object 迁移，不需要新增 Secret。

专业手册库由 `site/manuals/` 的内置手册和 Durable Object `MANUAL_LIBRARY` 保存的用户上传手册组成。`GET /api/manuals` 列出当前云端手册，`POST /api/manuals` 保存符合统一模板的新版本；相同 `id + version` 返回 409，不覆盖旧记录。手册正文要求 YAML 头信息、`allowed_scopes` 默认允许修改范围、优化规则章节和方案输出格式，单个文件最大 96 KB；未声明范围或未知范围拒绝上传，台词相关范围默认禁止，只有正文头显式包含 `dialogue_override: confirmed` 才允许。工作台「手册优化」页独立于排查扫尾：拥有自己的提示词输入、搜索式手册列表、名称与一句话功能预览、文件地址/上传入口和手册运行记录，不读取排查扫尾的原稿与确认项，也不向排查扫尾统一修改注入方案。详情中的“允许项/禁止项”初始值取手册 `allowed_scopes`，用户可点击条目逐项切换并恢复手册默认；手动覆盖只作用于当前手册版本的当前浏览器，不改手册文件。提示词不写“独立任务”说明，分析和执行指令都明确列出允许与禁止项。用户确认方案后，本页单独生成按方案执行指令。页面顶部仅保留“不要在排查扫尾进入修改阶段时做手册优化”的非拦截提醒。该功能沿用登录 Cookie 鉴权，不需要新增 Secret。

工具库由 Durable Object `TOOL_LIBRARY` 保存分类与工具，提供 `GET/POST/PUT/DELETE /api/tools` 和 `/api/tool-categories` 等云端接口。工作台「工作台管理」分组的第一个入口为「工具库」，页面采用响应式卡片网格：支持分类标签、标题/正文任意字搜索、每批最多展示 20 个并滚动继续加载、一键复制完整正文、新增/编辑/删除、分类新建/改名/删除、隐藏/显示和桌面拖拽或移动端上移/下移排序。工具卡片把上移、下移、隐藏、编辑固定在右上角，删除在左下角，放大的“一键复制”在右下角；标题最多两行、正文预览固定两行并保留底部操作区，避免文字溢出。默认保留「未分类」且不可删除；非空分类不能删除。所有内容仅对登录会话开放，不需要新增 Secret。

## 仓库保护

在 Settings → Rules → Rulesets 中为 `main` 添加规则，要求通过 Pull Request 更新，并禁止强制推送和删除分支。将写入权限仅给维护者，给 GitHub 账号开启双重验证。公开仓库中的源文件和历史记录始终可被任何人查看和下载。

V11.0.1 在 V11.0.0 本地大版本基线和线上 V10.1.33 之上按 --include-local 合并发布。V11.0.0 与 V10.1.33 的历史快照继续保留。后续每次修改或部署从 V11.0.2 开始递增。
