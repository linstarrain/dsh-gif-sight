# dsh-gif-sight · 动图分镜

DSH 的附件规范化只保留 GIF 的第一帧，模型因此看不到后面的动作。这个宿主插件不改 DSH 本体，也不改聊天里已经保存的附件：

- 上传 GIF 时，把原始字节另存到 `~/.dsh/gif-sight/原件/<sha256>.gif`。
- 模型取图（`readImageRequest`）时，把这张动图的请求版本换成一张带帧号、起始时间的连续分镜图（最多抽 12 帧，从左到右、从上到下按时间顺序）。
- 界面取图（`readImage`）时，把已登记的 GIF 原件原样还回去——聊天里看到的仍是会动的 GIF。
- 分镜按图片路由的目标尺寸和字节预算生成并缓存；静态 GIF 或转换出错时原样退回，不影响正常发图。
- 数据目录默认 `~/.dsh/gif-sight/`：`原件/`、`分镜/`、`logs/gif-sight.log`、`索引.json`。

## 安装

把整个目录放到 DSH 的插件目录，在 profile 的 `package.json` 的 `dependencies` 里登记它、并加进 `dsh.profile.bundles`，重启 DSH 生效。

## 依赖 / 环境变量

- Python 3 + Pillow（`pip install pillow`）
- `GIF_SIGHT_PYTHON`：Python 可执行文件路径，默认 `python`
- `GIF_SIGHT_ROOT`：数据目录，默认 `~/.dsh/gif-sight`

## License

MIT
