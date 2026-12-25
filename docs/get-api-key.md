# 申请商汤日日新（SenseNova）API Key

`photoshop_generate`、`photoshop_prompt`、`photoshop_relayer` 调用商汤日日新开放平台的
`https://token.sensenova.cn/v1`，需要你自己的 Key。其余工具（抠图、批处理、图层操作、
`photoshop_apply` 等）全在本机 Photoshop 里跑，不需要 Key。

## 推荐入口

**推荐入口（小浣熊活动链接，注册有配额）：**

<https://xiaohuanxiong.com/events/refer?code=6491838e92784d8cb2d332ef06b7a9ce>

也可以直接打开 <https://platform.sensenova.cn>。

## 步骤

1. 打开上面的链接，注册账号并完成**手机号验证**。
2. 进入 **控制台 → API Keys**，点「创建」，得到一枚 `sk-` 开头的密钥。
3. 复制保存（**仅显示一次**；丢了就删掉重建，不要试图找回）。
4. 填进本插件。DSH 版没有面板，三种方式任选其一：
   - 写进 `~/.dsh/.credentials.yaml`：`SENSENOVA_API_KEY: sk-...`
   - 或设环境变量 `SENSENOVA_API_KEY`
   - 或在单次调用里传 `api_key`
5. 验证是否读到：跑 `photoshop_status`，看到 `api key: found — photoshop_generate and photoshop_prompt are usable`
   就说明读到了（**不消耗额度**）。想测真实连通，跑一次 `photoshop_prompt`（一次便宜的文本调用）
   或 `photoshop_generate`（会消耗生成额度）。

## 费用与配额

**以控制台当前公示为准。** 当前商汤公测期免费：通用积分池 5 小时可用 **120,000 积分**
（周限额 **1,200,000**）；本插件实测做 10 张图约用 **5,000 积分**（会随模型、分辨率、工作流浮动）。
早期 U1.5 Lite 的「每 5 小时 1500 次请求」已不是现行口径。

`watermark=false` 可出无水印图（公测权益，后续可能收费）。

## 安全

仓库里**不含任何 API Key**，也不接受把 Key 提交到 issue、截图或代码里。
Key 只存在你本机的 `~/.dsh/.credentials.yaml`、环境变量或单次调用参数里；
不要把它写进代码、提交记录或发给别人。
