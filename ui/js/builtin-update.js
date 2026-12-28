/* 内置更新清单兜底
   ------------------------------------------------------------------
   Gitee 的 contents API 匿名访问可能被限流(403)，raw 直链在部分网络下
   SSL 失败。为保证"大家都能收到更新"，这里内置一份最新清单：
   当所有在线源都取不到时，用本清单判断新版本。
   发布脚本 tools/release_gitee.py 会在发版时自动更新本文件。            */

export const BUILTIN_MANIFEST = {
  version: "1.3.78",
  notes: "v1.3.78 更新：\n- 新增《云同步说明书》：说明数据默认只存在用户本地、不开同步不上传笔记，以及云端目录结构、内容指纹合并、端到端加密与配对码机制。\n- 坚果云 WebDAV：应用密码获取与配置步骤、免费版与付费版流量/空间/价格参考、墨云笔记实际流量估算。\n- 腾讯云 COS 私有桶：私有读写桶与最小权限子用户策略、标准存储/下行流量/请求按量价格、新用户免费额度与月费估算。\n- 应用内「云同步设置」新增加简明说明与完整说明书入口。",
  publishedAt: 1797862998485,
  files: {
    windows:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.78/inknote-1.3.78.exe",
      size: 17298432,
      sha256: "b5a95c7383410120bc68de4c5d3398e152254443df9fa4372cf20095722e1cad",
    },
    android:     {
      url: "https://gitee.com/one1eno/inknote/releases/download/v1.3.78/inknote-1.3.78.apk",
      size: 27514224,
      sha256: "a93c2b0c5e091799b276a0405cc4d92ad4eb570ab6354bf37f09f445315fb3fb",
    }
  },
};
