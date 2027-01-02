# 墨云笔记开发约定

- ChatGPT 负责需求分析、设计、编码、测试和交付本地补丁。不要通过 ChatGPT 上传代码、推送分支或发布版本。
- WorkBuddy 负责上传。每轮开发完成后由 WorkBuddy 核对工作区与远端状态，将同一源码提交同步到 GitHub `augustusu962995/moyun-notes` 和 Gitee `one1eno/inknote` 的 `main`，再分别核对远程提交号。
- 不强推，不覆盖远端独立提交。发现分叉、权限不足或网络失败时保留本地提交，分别报告两端状态。
- Gitee 的 `master` 保留给旧客户端更新和安装包。日常同步不修改发布分支、版本号或标签。正式发布遵循 CONTRIBUTING.md。
- 不提交凭据、个人笔记、备份、临时目录或编译产物。
