# 工作流宿主机验证权限

默认模板 `default` 下，后端和前端使用 `workspace`，以各自工作树为工作目录，并拒绝访问未授权的外部目录。

- 需要调用本机 GPU、执行原生构建或访问宿主机服务时，从项目母房启动工作流并显式传入 `hostAccess: true`，或使用 `profile: "host-verified"`。两种方法都会让后端和前端使用宿主机权限。Codex 使用 `danger-full-access`，Claude 使用 `bypassPermissions`。`hostAccess: false` 可以覆盖模板的默认授权。
- 只需给开发阶段开放额外的构建目录或数据盘时，传入 `extraAllowedDirectories: ["/media/martin/ssd-data"]` 即可。Codex 将目录加入可写根目录，Claude 将其加入工作目录列表。目录须存在且为真实的绝对目录。符号链接、带 `..` 的路径、文件、系统关键目录及用户凭据目录会被拒绝。
- 调研、审阅和总审可读取授权文件、查询状态和长任务列表。内置通用 Shell 在这些阶段关闭。Codex 审阅使用只读沙盒并关闭直接网络访问，Claude 审阅只开放内置文件查询工具。选中 Antigravity ACP 或 OpenCode 时，工作流记录权限失败并切换候选模型。
- 启用 `hostAccess` 后，可在项目母房的 `tedcub_workflow(action="start")`、`POST /api/workflows/runs` 或工作流模板中配置 `reviewLoopbackUrls`。清单最多 8 项，例如 `["http://127.0.0.1:18300/health"]`，随 run 一同保存。启动参数可覆盖模板清单。
- 活动审阅房可重复调用 `tedcub_workflow(action="probe_loopback", url="http://127.0.0.1:18300/health")` 获取目标的 HTTP 状态。配置了清单时，省略 `url` 会批量核验清单，传入 `url` 时只能核验该清单中的目标。只开启 `hostAccess` 或使用无清单的 `host-verified` 时，必须传入 `url`，缺少时返回 `400`。服务端通过 HTTP GET 直接访问本机回环地址，禁止 Tedcub 控制端口、自定义请求头和请求体，也不跟随重定向。越权或不符合规则的请求返回 `403`。
- 工作流运行、等待关口或等待最终审阅时，当前活动且未归档的开发子房可以通过绑定房间身份的工作流工具启动或停止本阶段受管长任务。项目母房可继续管理所属工作流的任务。HTTP 列表接口仍可查询，启动和停止请求返回 `403`。工作目录须位于本阶段工作树或工作区，或者经校验的附加目录。生效设置随工作流写入 `run.yaml`。
- 默认受管长任务通过 Linux `bubblewrap` 运行，挂载本阶段工作树或工作区及已授权的附加目录，并遮蔽已有的凭据文件和 Tedcub 控制目录。`workspace` 预设隔离宿主机网络。缺少 `bubblewrap` 或无法创建用户命名空间时，沙盒任务启动请求返回 `503`。
- 显式启用 `hostAccess` 且开发阶段使用 `full-auto` 时，受管任务以 `host-native` 模式直接在宿主机运行，保留用户总线、挂载视图与工具链环境，并从业务子进程环境中剥离 Tedcub 控制面凭据。启动前仍校验工作目录、命令的字面路径及符号链接目标。`host-native` 与已授权开发子房处于同一宿主机权限边界。设置 `TEDCUB_LONG_TASK_HOST_NATIVE=0` 可让后续启动走 `bubblewrap`。
- 两种隔离模式都优先由 `systemd --user` 托管，用户总线不可用时使用 detached wrapper。长任务列表记录实际的隔离方式，旧记录按 `bwrap` 展示。
- Codex AppServer 仅自动批准内置 `tedcub-memory` 白名单内的工具。只读工作流子房可查询状态和长任务列表，审阅子房可额外提交结构化审阅，并在上述条件下执行回环核验。开发预设允许同阶段长任务操作和常用记忆写回。CLI 回退使用相同的逐工具批准规则。Tedcub 在执行前校验房间身份、阶段和所属运行。
- 调研成功后，`run.yaml` 同时保存当前契约全文和版本。开发、返修、复审和重启续跑使用该版本的全文。只存有摘要的旧账本会提示查阅调研子房原文。

## 仅待宿主机验证证据

当审阅的全部 P0/P1 都标为 `environment_blocker` 时，运行进入 `waiting_gate`，关口类型为 `host_verification`。审阅仍保留阻断记录。只有在缺少宿主硬件、隔离权限或外部服务的验证证据时，才使用这项分类。混合审阅继续修复其中的代码或契约问题。

- 宿主机回执就绪后，使用当前关口 ID 选择 `re-review`，在 `reason` 填写回执路径和摘要。工作流直接进入下一轮只读审阅，审阅提示会带上这段说明。HTTP 复用 `POST /api/workflows/runs/:runId/gate`，项目 bot 从所属项目母房调用 `tedcub_workflow(action="answer_gate")`。
- `bot-auto` 默认允许项目 bot 直接复审 3 次，可在启动参数或工作流模板设置 `maxBotAutoHostReReviews`，设为 `0` 时交由主人处理。每次成功的 bot 作答消耗一次额度。额度用完后，下一个宿主关口由主人作答。人工直接复审和普通代码返修各自保留原有计数。
- 关口可直接复审、总结、停止，或由主人指定阶段返修。重复针对同一环境问题定向返修时，若未确认工作区内容或宿主访问能力有变化，关口保持等待并返回 `409`。
