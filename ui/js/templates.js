/* 内置模板库 */

const y = (blocks) => {
  let cur = 0;
  return blocks.map((b) => {
    const h = { text: 84, todo: 120, table: 300, code: 160, image: 200 }[b.type] || 100;
    const out = { ...b, x: 0, y: cur };
    cur += (b.type === "text" ? Math.max(60, Math.ceil((b.html || "").length / 24) * 26) : h) + 18;
    return out;
  });
};

export const TEMPLATES = [
  {
    id: "meeting",
    name: "会议纪要",
    icon: "todo",
    desc: "时间地点、议题、结论与行动项，一次会议一页说清。",
    build: () =>
      y([
        { type: "text", w: 680, html: "<b>时间</b>：<br><b>地点</b>：<br><b>参与人</b>：<br><b>主持人</b>：" },
        { type: "text", w: 680, html: "<b>议题</b><br>1. <br>2. <br>3. " },
        {
          type: "table", w: 760, h: 260, name: "行动项.xlsx", mode: "embed",
          source: { path: "", ext: "xlsx" },
          sheets: [{ name: "行动项", cols: 4, rows: [["行动项", "负责人", "截止时间", "状态"], ["", "", "", "待开始"], ["", "", "", "待开始"], ["", "", "", "待开始"]] }],
          active: 0, density: "comfortable", headerRow: true, showRowNo: false, formulas: {},
        },
        { type: "text", w: 680, html: "<b>结论与待确认</b><br>· " },
      ]),
  },
  {
    id: "diary",
    name: "每日日记",
    icon: "text",
    desc: "今天做了什么、卡在哪里、明天先做哪件事。",
    build: () =>
      y([
        { type: "text", w: 660, html: "<b>今日三件事</b>" },
        { type: "todo", w: 600, items: [{ text: "", done: false }, { text: "", done: false }, { text: "", done: false }] },
        { type: "text", w: 660, html: "<b>卡点与想法</b><br>" },
        { type: "text", w: 660, html: "<b>明天第一件事</b><br>" },
      ]),
  },
  {
    id: "reading",
    name: "读书笔记",
    icon: "file",
    desc: "摘录 + 自己的话，读完能复述才算读过。",
    build: () =>
      y([
        { type: "text", w: 660, html: "<b>书名</b>：<br><b>作者</b>：<br><b>读完日期</b>：" },
        { type: "text", w: 700, html: "<b>核心观点</b><br>用三句话说清这本书在讲什么。" },
        { type: "code", w: 640, lang: "摘录", code: "「」" },
        { type: "text", w: 700, html: "<b>我的行动</b><br>" },
      ]),
  },
  {
    id: "kanban",
    name: "项目看板",
    icon: "table",
    desc: "待办 / 进行中 / 已完成三栏，拖动文字块即可移动。",
    build: () =>
      y([
        { type: "text", w: 220, html: "<b>待办</b>" },
        { type: "todo", w: 220, x: 0, items: [{ text: "需求梳理", done: false }, { text: "竞品参考", done: false }] },
        { type: "text", w: 220, x: 250, html: "<b>进行中</b>" },
        { type: "todo", w: 220, x: 250, y: 40, items: [{ text: "详情页改版", done: false }] },
        { type: "text", w: 220, x: 500, html: "<b>已完成</b>" },
        { type: "todo", w: 220, x: 500, y: 40, items: [{ text: "价格表统一", done: true }] },
      ]),
  },
  {
    id: "travel",
    name: "旅行计划",
    icon: "image",
    desc: "行程表 + 打包清单，出门前照着勾。",
    build: () =>
      y([
        { type: "text", w: 660, html: "<b>目的地</b>：<br><b>日期</b>：<br><b>同行</b>：" },
        {
          type: "table", w: 720, h: 240, name: "行程.xlsx", mode: "embed",
          source: { path: "", ext: "xlsx" },
          sheets: [{ name: "行程", cols: 3, rows: [["日期", "上午", "下午"], ["D1", "", ""], ["D2", "", ""], ["D3", "", ""]] }],
          active: 0, density: "comfortable", headerRow: true, showRowNo: false, formulas: {},
        },
        { type: "todo", w: 600, items: [{ text: "证件 / 充电器", done: false }, { text: "订票与住宿确认", done: false }, { text: "常备药", done: false }] },
      ]),
  },
];
