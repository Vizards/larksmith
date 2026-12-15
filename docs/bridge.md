# Agent 使用指南

larksmith 通过远程 MCP 提供官方飞书 CLI 能力。Agent 按任务选择账号，发现命令，
执行读写，并通过图片和文件工具取得实际内容。

## 选择账号

调用 `lark_bridge_status` 查看已配置账号及授权状态。每个业务工具都通过 `account`
指定账户别名，例如 `primary` 或 `team-a`。这使同一 Agent 可以在不同任务间切换身份。

账号需要连接时，调用 `lark_connect_account` 的 `start`，展示返回的飞书验证链接；
用户完成授权后调用 `complete`。正常业务调用按需续期，每日维护也会主动续期。

## 发现并执行命令

1. 用 `lark_cli_catalog` 的 `query` 搜索，沿 `nextOffset` 翻页。
2. 将返回的 `command` 数组再次传入 catalog，查看参数、风险、执行条件和 API JSON Schema。
3. 用 `lark_cli_help` 查看官方帮助；通过 `skill="lark-doc/..."` 读取相关指南。
4. 读取使用 `lark_cli_read`，写入使用 `lark_cli_write`，传入选定 `account` 和参数对象。

参数键使用官方 flag 名称，省略 `--`。对象转换为内联 JSON，列表展开为重复 flag。
例如 `drive/files/copy` 的参数为：

```json
{
  "file-token": "SOURCE",
  "data": {"folder_token": "TARGET", "name": "Copy", "type": "docx"}
}
```

目录由 CLI schema 和官方 help 生成，默认搜索只列可派发的 user 命令，过滤后再分页。
`includeUnavailable=true` 用于诊断上游完整目录；不会启用 bot、文件路径或其他受限能力。
直接查不可用命令时返回限制与已确认的 `alternatives`，默认不返回可直接照抄的执行参数。
搜索中的 `alternativeRoutes` 也会指出专用工具入口。没有已确认的替代路径时不猜测。

例如原始 `im chats create` 的上游元数据仅支持 bot，但 `im +chat-create` 支持 user；
应查后者的参数，不能直接搬用原始 JSON，也不能因此判定所有建群路径均不可用。
两个快捷命令 `im +chat-create`、`im +chat-update` 都不接受 avatar；自定义群头像用下方
IM 图片上传，再调用支持 user 的 `im chats update`。

需要文件的命令以详情中的 `fileTransport` 为准。`blockedParameters` 与 `bridgeReservedFlags` 不能自行传入。
官方 help/skill 保留上游原文，可能包含 bot 或本地工作流，不能取代桥接目录判断。
`executable=true` 仍不证明用户已授权所有 scopes、资源可见或该操作已实测。

风险同时取自原始 API schema 和官方 help；help 支持风险标签后的括号说明。
仅一处提供已知风险时使用该值；未知、重复或相互冲突的标注会阻止调度。

执行器将 argv 直接交给 CLI，并设置该命令的 user 身份与风险策略。CLI 负责业务参数
校验和 API 调用。请求输入最大 256 KiB、输出最大 1 MiB、CLI 执行时间最长 120 秒；
大结果通过分页和显式窗口读取。MCP HTTP 请求体最大 512 KiB，工具参数最多包含
10,000 个嵌套数组元素或对象成员。

## 写入与回执

从 `lark_cli_catalog` 返回的 `writeRequest` 获取一个新 `requestId`，每个独立动作使用
不同 ID；重试时沿用原 ID 和参数，不修改其中的时间。ID 格式为
`w2_<Unix 毫秒时间>_<至少 8 位唯一后缀>`，有效期从生成时起固定为 **60 分钟**。
Agent 可生成相同格式的新 ID，也可直接使用目录或错误响应给出的建议值。

回执按请求独立加密存入 Redis，通过原子条件写入协调并发，没有全局 256 条上限。
有效期内完成的请求返回原结果；5 分钟内仍执行中的请求拒绝并发重复执行，超过 5 分钟
仍未确认的请求要求核对目标，不自动重跑。单条结果上限仍为 64 KiB。
请求过期后直接拒绝；Redis 在请求到期后额外保留 5 分钟供在途调用收尾，然后自动删除。
不依赖每天的清理任务，也不保留长期回执或永久防重复标记。

旧格式或过期 ID 会返回 `writeDisposition=not_dispatched` 和 `suggestedRequest`。
这只表示本次没有派发，不能证明此前没有成功；先核对目标，再决定是否用新 ID 补做。
不得把建议 ID 当作自动重试指令。旧版本正在执行的动作也必须完成核对后再替换。

修改已有内容时先读后写，并回读验证。高风险写入在取得用户授权后设置
`highRiskConfirmed=true`。发送消息、修改权限和删除资源都应依据明确的用户意图执行。

## 图片与文件

`lark_docs_image` 读取文档图片；`lark_messages_image` 读取聊天消息图片，两者均返回
原生 MCP 图像。消息图片传入官方 `om_` messageId 和同一 account；纯图片消息和
富文本 post 内图片都可读取。多图按零起始的 imageIndex 选择（默认 0），返回
availableImages；需要其他图片时继续指定序号。工具先读取当前消息，核验未撤回并
从真实图片元素提取 key，再通过官方 CLI 下载，不能用消息文字里伪造的引用代替。
支持 PNG、JPEG、GIF、WebP，每张最多 2 MiB；不自动缩图、不保证动画帧展示，暂不
读取消息表情、视频或通用附件。链接解析与图片读取是独立步骤，不自动批量下载整段聊天。

`lark_files_read` 读取 Drive 文件、文档附件或聊天文件（包括话题回复）。
聊天文件传 `source="message"`、官方 `om_` messageId，并将同一消息的 file_key
放入 fileToken；不能将 IM file_key 当作 Drive 或 Docx token。先用消息读取或
`lark_message_link_read` 定位，再读取文件：

```json
{
  "account": "team-a",
  "source": "message",
  "messageId": "om_MESSAGE_ID",
  "fileToken": "file_RESOURCE_KEY",
  "operation": "text"
}
```

工具先核验当前消息可见且未撤回、资源 key 确实属于消息，再下载实际字节。
支持 file/audio/media 消息和 post 中明确的 file 元素；合并转发容器、文件夹、贴纸
尚不支持。返回原始字节不等于解析 PDF、Office 或转录音视频；这些交给客户端处理。
`text` 仅适用于 UTF-8 文本；二进制使用 `chunk` 或 `resource`。
通用命令不再接受 `download-resources=true`，避免仅返回马上失效的服务器临时路径。

`lark_files_upload` 默认 `destination=drive`，创建 Drive 文件，返回文件 token、URL、
字节数和 SHA-256。IM 图片使用 `destination=im_image`，必须明确
`imageType=avatar` 或 `message`，返回 `imageKey`（上游 `image_key`）。两类 token 不可互换。

IM 图片上传复用官方 `im images create`、同一 user 身份、回执与临时文件清理。
支持 PNG/JPEG/GIF/WebP，按字节签名识别，最大 10,000,000 字节；尺寸由飞书校验：
头像不超过 4096×4096，GIF 同时不超过 2000×2000，其他消息图片不超过 12000×12000。
不自动转换、缩图或发送消息。其他图片格式尚未纳入此传输适配。

群头像流程：上传 `imageType=avatar` → 取原样 `imageKey` → 使用同一账号调用
`lark_cli_write(command=["im","chats","update"], parameters={"chat-id":"oc_…","data":{"avatar":"返回的 imageKey"}})`
→ 回读群信息。上传本身不会修改群；更新前需要用户修改该群的授权。
不要自行补 `img_` 前缀：头像和消息图片返回的 key 格式可能不同。
`folderToken` 仅适用 Drive。邮件附件、Base 记录附件和普通 IM 文件可使用下方通用入口。

### 在 CLI 命令之间传递文件

先查 `lark_cli_catalog(command=…)`。若详情包含 `fileTransport.inputs`，指定的参数可以
使用临时 `fileRef`。本地路径、文件 URL、飞书资源 token 和剪贴板不能直接充当引用。
引用有三种来源。

1. 用 `lark_files_upload(destination="staged", …)` 暂存真实字节，支持原生文件、
   小文件 base64、临时 HTTP 上传或 begin / chunk / commit。此时不会在飞书创建资源。
2. 对已有的 Drive 文件、文档附件或聊天文件使用 `lark_files_read(operation="stage", …)`。
   聊天文件仍须通过消息校验。可用 `name` 指定带扩展名的文件名。暂存保留读取时的
   快照，源文件后续变更或撤回不会同步删除副本。
   云盘文件需要转发或按格式导入时，使用 `source=drive`、`operation=stage`、
   `fileToken` 和带真实后缀的 `name`（例如 `预算.xlsx`）。直接捕获 `drive +download`
   会得到名为 `result` 的文件，转发时 CLI 可能将它识别为普通二进制附件。
3. 对有 `fileTransport.captureOutput` 的命令，在 `lark_cli_read` 顶层传入
   `captureOutput=true`，从 `files[]` 取得引用。默认关闭，普通读取不额外暂存。
   启用捕获但未生成文件时会报错。批量下载妙记时，按每条成功记录的
   `saved_path.fileRef` 取对应文件，保留失败项。无法确认对应关系时停止，不按序号匹配。
   `minutes +detail` 仅支持普通详情查询，暂不支持转写文件。
   `note +transcript` 默认保留 `.md` 后缀，可直接复用为 Markdown 输入。
   `transcript-format=plain_text` 使用 `.txt`。

关闭捕获只表示不保留文件。`sheets +workbook-export` 此时只返回任务信息，
`drive +export` 和 `drive +export-download` 仍会下载。目录用 `downloadsByDefault`
标出这类命令。桥接监视临时目录中的数量和大小，结束后复核并清理。CLI 在内存里处理
或写入磁盘前已经下载的流量无法撤回。只想预演时应选支持 `dry-run` 的命令。

例如导出一份 PDF，取得 `files[0].fileRef` 后，按用户要求把它作为任务附件。

```json
{
  "account": "primary",
  "command": ["drive", "+export"],
  "parameters": {"doc-type": "docx", "token": "DOCUMENT_ID", "file-extension": "pdf"},
  "captureOutput": true
}
```

```json
{
  "account": "primary",
  "command": ["task", "+upload-attachment"],
  "parameters": {"resource-id": "TASK_ID", "file": {"fileRef": "RETURNED_FILE_REF"}},
  "requestId": "NEW_REQUEST_ID_FROM_CATALOG"
}
```

- `single` 接受一个 `{"fileRef":"…"}`。`repeat` 还接受这样的对象数组，
  如邮件的 `attach` 和 Base 的 `file`。`multipart` 由服务补齐表单字段，
  例如 `im/files/create` 的 `file`，仍按上游要求提供 `data`。
- `lark_files_upload` 也可直接传顶层字符串 `fileRef` 代替 `file` 或 `data`，
  用于 Drive、Docx 和 IM 图片。每次独立写入都要新的请求 ID。发送、覆盖、删除等
  操作仍须明确的用户意图和相应账号权限。
- 取回字节用 `lark_files_read(source="staged", fileRef=…, operation="chunk")`，
  也可选择 `info`、`text`、`resource`。通用 CLI 返回的路径仅为临时执行信息，
  不可作为后续输入。多文件输出仅接受单层目录中的非空常规文件。
- 同一客户端、同一账号下可以重复使用引用。单次最多 8 个文件、合计 32 MiB，
  还受各业务接口自身限制。引用自开始暂存起有效 24 小时。提前释放用
  `lark_files_upload(action="cancel", uploadId=文件引用)`。只读客户端也可释放自己在该账号
  已完成的临时副本。释放不撤销飞书操作。`cleanupPending=true` 表示引用已作废，每日任务将重试清理。
- 邮件附件名不能包含英文逗号或以空白结尾。邮件正文不能引用本地图片路径。
  `im +messages-send` 和 `im +messages-reply` 的图片与视频封面均限 5 MiB。
  检查发生在读取附件分片之前。超限时请压缩并重新暂存，使用新的引用和请求编号。
  该限制不适用于表格插图或 `destination=im_image` 专用上传。

### 在文档末尾添加附件或图片

使用 `lark_files_upload`，指定 `destination=docx` 和 `doc`。目标可以是新版文档 ID、
飞书 HTTPS `/docx/` 链接，或指向新版文档的 `/wiki/` 链接。知识库链接由 CLI 解析，
需要对应的节点读取权限。链接的查询参数、锚点不指定插入位置。先确认目标和现有内容，
每次只追加一个块。上传到 Drive 后粘贴链接、复用 IM 图片 key 都不能替代此操作。

以下示例把内容为 `Hello` 的小文件作为附件插入。替换账号、文档和请求 ID，实际使用时
提供相应文件的真实字节。

```json
{
  "account": "primary",
  "destination": "docx",
  "doc": "https://example.feishu.cn/docx/DOCUMENTID",
  "name": "hello.txt",
  "data": "SGVsbG8=",
  "requestId": "REQUEST_ID_FROM_CATALOG"
}
```

- `mediaType=file` 为默认值，保留附件文件名。可选 `fileView=card`（默认）或 `preview`，
  实际预览能力取决于文件类型和飞书客户端。CLI 帮助列出的 `inline` 在创建文件块时
  被飞书拒绝，桥接不提供该选项。
- `mediaType=image` 插入图片块，支持 PNG、JPEG、GIF、WebP。可选 `align`
  （`left`、`center`、`right`）、`caption`、`width` 和 `height`（1–10000 像素）。
  WebP 请同时提供宽高或都省略。IM 专用的 `imageType` 不适用于文档。
- 成功时返回 `documentId`、`blockId` 和 `fileToken`。用 `lark_docs_read` 回读文档，
  附件用 `lark_files_read(source=media, fileToken=…)` 核对字节和 SHA-256，图片用
  `lark_docs_image(mediaToken=…)` 查看。
- 文档插入由官方 `docs +media-insert` 执行。上传或绑定失败时，CLI 可能按原位置删除占位块。
  如果协作者在此期间增删了内容，回滚可能误删其他块。失败或超时后，先核对回执并回读文档，
  必要时通过文档历史记录核对和恢复内容。确认插入结果前，避免换新请求 ID 重试。
- 如果上传和清理都失败，且 CLI 返回可识别的回滚警告和错误，回执的 `result.error` 会包含
  `rollback=failed`、占位块的 `blockId` 和上游错误码 `code`。网络异常等没有错误码时可查看
  `type`。请用块编号核对文档，确认占位块是否仍然存在。

### 客户端本地文件的可选 HTTP 上传

仍只配置一个 MCP 地址。优先使用宿主的原生附件能力。对于能读取指定文件并发送
HTTP 的客户端，可以让 MCP 签发临时上传凭证。无需安装飞书 CLI，也不要求具备 Shell。
只提供本地路径无法传输文件。没有文件访问能力时，请用户通过支持附件的入口提供文件。

1. 调用 `lark_files_upload`，传入 `action=prepare`、账号、明确的 `destination` 与目标参数、
   文件名 `name`、总字节数 `bytes`、整份文件的小写十六进制 `sha256` 和新的 `requestId`。
2. 将回包的 `headers` 仅用于同一服务的 `uploadUrl`。只发送原始字节，不加 multipart、
   不转 base64、不跟随重定向。请求头中包含临时凭证，避免写入日志、聊天或命令历史。
   上传头最长有效 10 分钟，受原 OAuth 令牌和请求窗口限制。撤销原授权后无法继续使用。
3. 按返回模式处理，避免在不确定时重复写入。

| 模式 | 传输与结果 |
| --- | --- |
| `direct` | 目标为 Drive、Docx 或 IM 且文件不超过 4 MiB。向返回的地址 POST 一次，校验后立即通过 CLI 写入飞书，跳过 Blob。检查 JSON 中的 `ok`，不能只看 HTTP 状态。IM 返回 `imageKey`，发送消息需另行授权。 |
| `parts` | `staged` 或超过 4 MiB。按 `partBytes` 分组，每组 POST 一次，额外设置 `X-Upload-Index`，从 0 开始，只有末组可短。逐组确认 `accepted` 后，原 MCP 客户端用同账号和 `uploadId` 调用 `action=commit`。此时校验整份文件摘要，再生成 `fileRef` 或写入指定飞书目标。 |

超时或凭证过期时，在原请求窗口内用原参数重新 `prepare`。若已完成则直接返回回执。
尚未确认的分组只能重传相同字节，预留分片位置不能证明传输已完成。直传没有暂存清单，
无法用 `cancel` 撤销。若出现写入结果未知的提示，先核对目标。需要先暂存、确认后再
写入的工作流，可明确选择 `staged`，拿到引用后用新的请求编号执行后续动作。

### 文件传输和重试

| 方式 | 用法 |
| --- | --- |
| 原生 `file`，`action=upload` | 传入客户端附件或生成文件，最大 32 MiB。 |
| `data`，`action=upload` | 传入实际 base64 字节，编码前最大 256 KiB。 |
| `prepare → HTTP POST` | 原始字节每次最多 4 MiB，`parts` 模式还需通过 MCP 提交。 |
| `begin → chunk → commit` | 最大 32 MiB；每片 256 KiB，末片可更小；提供总大小和 SHA-256。 |
| 读取 `info` / `text` / `chunk` | 下载最大 32 MiB；文本与二进制按显式字节窗口返回。 |
| 读取 `resource` / 图片 | 返回最大 2 MiB 的原生 MCP 内容。 |

原生附件使用 `openai/fileParams`：包含 `download_url`、`file_id`，以及可选的
`mime_type`、`file_name`。Chat 和 Work 可能向模型呈现字符串形式，此时传入客户端
运行环境中的实际文件路径，由平台转换为下载对象。其他客户端可使用 base64 或分块传输。

原生下载访问公开 HTTPS 目标，固定 DNS 解析结果，逐跳校验重定向，并限制时间和大小。
原生附件、小型 base64 和分块上传共用校验和与回执流程。`inputRoute` 标识实际输入方式。

分块上传绑定客户端、账号、requestId、文件名、目标、图片用途、大小和哈希。
目标参数（含文档、媒体类型和展示选项）只在 `begin` 或 `prepare` 时指定，后续 chunk/commit/status/cancel 不再传入。
相同分片可重复提交；
`status.stagedIndices` 包含已预留的位置，调用结果待确认时重新提交对应分片后再 commit。
文件分片加密暂存于私有 Blob，24 小时后过期，上传完成即清理；每日任务继续清理过期数据。
上传的 `prepare` / `begin` / `upload` 同样使用上述 60 分钟请求 ID；分块上传必须在这个窗口内
`commit`。暂存清单仍保留 24 小时，已完成上传可以通过清单回读结果；24 小时不延长
首次提交的写入有效期。过期后先核对目标，再取消暂存并重新开始。

暂存容量为最多 32 个清单、96 MiB 文件，包含可用的临时引用。`cancel` 可取消尚未派发的上传或释放引用，
取消后释放预留容量。状态为 `committing` 时不能取消或补片，请用 `status` 查询结果。
提交已完成时保留原回执。若提交进程中断，最长 5 分钟后可用原上传 ID 再次查询或提交，
仍受原请求有效期和写入回执约束。遇到结果不确定时先核对目标。
已创建的飞书文件通过相应删除命令管理。取消暂存不撤销文档插入、已上传的 IM 图片或群头像修改；
当前官方目录没有删除 IM 图片资源的入口，不承诺此类资源随群解散一并删除。

优先使用客户端原生附件，减少逐片请求。以 24 MiB 文件为例，分块方式需要 96 次 chunk
调用。直接读取飞书不同窗口时会重新下载源文件。暂存后只读取窗口所需分片，需要完整文件时可组装分片并核对 SHA-256。

## 特殊适配

业务命令使用通用调度。以下适配负责远程执行中的身份、文件与生命周期：

| 范围 | 处理方式与原因 |
| --- | --- |
| Auth、config、profile、update、doctor、whoami | 服务管理账号绑定、续期和固定 CLI 版本，统一完成运行环境配置。 |
| 图片、Drive 文件、文档附件 | 文件工具传输实际字节。Drive、IM 图片和 Docx 共用上传入口。`docs +media-insert` 与 `docs +media-upload` 需要本地输入，均不直接派发。文档上传在隔离目录中按校验过的文件名写入，调用 `docs +media-insert` 后清理。只支持文末追加，不能向任意已有块绑定素材。 |
| `docs/+create`、`docs/+update` | 接收校验后的 DocxXML 子集，生成临时输入文件；支持已有 token 引用。 |
| Slides XML、mail HTML、Base form JSON | 内联内容及已有 token 引用走通用调度；带本地附件的工作流在 CLI 环境执行。 |
| CLI 文件参数和输出 | `fileTransport` 列出可映射的普通文件、重复附件、表单文件和可捕获输出。其余路径、剪贴板、嵌入式媒体与持久目录工作流保持受限。 |
| apps、event、Drive 同步、`docs/+script` | 这些流程需要持久工作目录或长期执行，应在适合的 CLI 环境中运行。 |
| 身份与风险元数据 | 调度选择具有 user 身份和明确风险等级的命令。 |
| 表格与文档快捷工具 | 提供明确的表格范围、文档读取模式和图片输出。 |
| 聊天图片和文件传输 | `im/+messages-resources-download` 被上游标为 write，因为会写本地文件；专用工具固定 type=image 或 file、临时输出路径和 user 身份，仅执行远程读取，并返回真实 MCP 内容。完成或失败后清理临时目录。目录将该命令标为不可直接派发，消息列表的下载参数也引导到专用工具，不开放任意路径或修改上游风险分类。 |
| 复制消息链接（实验，默认关闭） | 公共 CLI 尚无 token 链接解析入口；使用网页只读 RPC 解析定位、文本快照；读取当前话题时先反查候选会话并精确比对内部 ID，再接回官方 CLI。明确的 oc_ + 非负 position 链接直接使用官方读取，分页和失败边界不隐藏。独立网页会话经身份核验和每日心跳维护；尚不能保证长期续期，也不下载媒体。见[实验范围](message-links-experiment.md)。 |

Base 记录读取在上游默认生成 NDJSON 文件；桥接通用调度显式指定 JSON，返回内联数据，
保留业务 `json` 参数。JSON 模式沿用上游较小的读取窗口（list 默认 100、最大 200），
继续通过显式分页取得大结果。远程目录同时检查原始 API 身份元数据与快捷命令的 `--as`
帮助；上游仅支持 bot 的命令不可派发，服务不会切换身份。

新增适配时在此说明原因和范围；普通命令的发现问题统一在目录生成器中处理。

## 客户端授权与维护

ChatGPT、Codex、Claude Code 和 Antigravity 可使用各自 OAuth 客户端元数据连接服务。
客户端元数据无需预先加入名单，但必须使用 HTTPS 域名；连接时拒绝特殊用途和内网
地址，且不跟随重定向。保护无法启用时停止抓取。动态注册和元数据客户端可登记
HTTPS 回调，本机回环地址也可使用 HTTP；回调不允许用户信息或片段。授权请求
仍需匹配该客户端登记的回调，并使用 PKCE 和所有者登录。授权页面显示客户端标识与
回调地址，便于所有者核对；各客户端独立保存 OAuth 凭据。

每日维护续期已配置账户并清理分片和回执，业务调用按需刷新。`lark_bridge_status`
提供账户到期时间、最近维护结果及需要处理的提示。年度授权提醒和维护检查见
[运维与用量](operations.md)。

CLI 维护步骤见 [贡献指南](../CONTRIBUTING.md)。

参考：[官方 CLI 扩展](https://github.com/larksuite/cli/tree/v1.0.101/extension)、
[OpenAI 文件输入](https://developers.openai.com/plugins/reference#define-file-inputs)、
[Vercel Node 运行时](https://vercel.com/docs/functions/runtimes/node-js)。
