//! 本地表格解析。
//!
//! * `.xlsx` / `.xlsm` 走 umya-spreadsheet：**保留合并单元格、单元格底色、字体、对齐、
//!   列宽行高、数字格式**，这样页面内预览才和 OneNote 里看到的一致。
//! * `.xls` / `.ods` 走 calamine（老二进制格式没有可靠的样式信息，只取数值）。
//! * `.csv` / `.tsv` 走 csv crate，带 GB18030 兜底。

use calamine::{open_workbook_auto, Data, Reader};
use serde::Serialize;
use std::collections::HashMap;
use std::io::Cursor;
use std::path::Path;
use umya_spreadsheet::Workbook;

const MAX_ROWS: usize = 3000;
const MAX_COLS: usize = 120;

#[derive(Serialize, Clone, Default)]
pub struct CellDto {
    pub v: String,
    #[serde(skip_serializing_if = "is_zero_u16")]
    pub s: u16,
}

fn is_zero_u16(v: &u16) -> bool {
    *v == 0
}

/// 与前端一一对应的样式表（前端按下标取用，相同样式只存一份）
#[derive(Serialize, Clone, Default, PartialEq, Eq, Hash)]
pub struct CellStyle {
    #[serde(skip_serializing_if = "is_false")]
    pub bold: bool,
    #[serde(skip_serializing_if = "is_false")]
    pub italic: bool,
    /// 字号（px），0 表示用默认
    #[serde(skip_serializing_if = "is_zero_u32")]
    pub size: u32,
    /// 文字颜色 #RRGGBB
    #[serde(skip_serializing_if = "String::is_empty")]
    pub color: String,
    /// 填充色 #RRGGBB
    #[serde(skip_serializing_if = "String::is_empty")]
    pub bg: String,
    /// left / center / right
    #[serde(skip_serializing_if = "String::is_empty")]
    pub align: String,
    /// top / middle / bottom
    #[serde(skip_serializing_if = "String::is_empty")]
    pub valign: String,
    #[serde(skip_serializing_if = "is_false")]
    pub underline: bool,
    #[serde(skip_serializing_if = "is_false")]
    pub strike: bool,
    #[serde(skip_serializing_if = "is_false")]
    pub wrap: bool,
    /// 有边框时前端画细线
    #[serde(skip_serializing_if = "is_false")]
    pub border: bool,
}

fn is_false(v: &bool) -> bool {
    !*v
}
fn is_zero_u32(v: &u32) -> bool {
    *v == 0
}

#[derive(Serialize, Default)]
pub struct Sheet {
    pub name: String,
    pub rows: Vec<Vec<CellDto>>,
    pub cols: usize,
    pub styles: Vec<CellStyle>,
    /// [r1, c1, r2, c2] 0 基、含端点
    pub merges: Vec<[u32; 4]>,
    /// 每列宽度（px），0 表示自适应
    pub widths: Vec<u32>,
    /// 每行高度（px），0 表示自适应
    pub heights: Vec<u32>,
    /// 0 基、隐藏的行号（Excel 里被隐藏 / 被筛选掉的行，预览必须同样不显示）
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub hidden_rows: Vec<u32>,
    /// 0 基、隐藏的列号
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub hidden_cols: Vec<u32>,
}

#[derive(Serialize)]
pub struct TableImport {
    pub path: String,
    pub name: String,
    pub ext: String,
    pub sheets: Vec<Sheet>,
    pub truncated: bool,
    pub merged: Vec<String>,
}

/* ---------------- 公共入口 ---------------- */

pub fn import(path: &Path) -> Result<TableImport, String> {
    let ext = path
        .extension()
        .map(|s| s.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let name = path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "表格".into());
    let path_str = path.to_string_lossy().to_string();

    let (sheets, truncated) = match ext.as_str() {
        "csv" | "tsv" | "txt" => {
            let bytes = std::fs::read(path).map_err(|e| format!("读取表格失败: {e}"))?;
            let s = text_sheet(bytes, &ext)?;
            (vec![s], false)
        }
        "xlsx" | "xlsm" => match read_xlsx_path(path) {
            Ok(v) => v,
            Err(e) => {
                // 样式解析失败时退回 calamine，至少把数据读出来
                eprintln!("[inknote] xlsx 样式解析失败，回退纯数据模式: {e}");
                calamine_sheets(path)?
            }
        },
        _ => calamine_sheets(path)?,
    };

    if sheets.iter().all(|s| s.rows.is_empty()) {
        return Err("这个文件里没有读到任何数据（可能是空表或受保护的工作簿）".into());
    }

    Ok(TableImport {
        path: path_str,
        name,
        ext,
        sheets,
        truncated,
        merged: Vec::new(),
    })
}

/// 拖拽 / 粘贴进来的文件没有磁盘路径
pub fn import_from_bytes(name: &str, bytes: Vec<u8>) -> Result<TableImport, String> {
    let ext = Path::new(name)
        .extension()
        .map(|s| s.to_string_lossy().to_lowercase())
        .unwrap_or_default();

    let (sheets, truncated) = match ext.as_str() {
        "csv" | "tsv" | "txt" => (vec![text_sheet(bytes, &ext)?], false),
        "xlsx" | "xlsm" => match read_xlsx_reader(Cursor::new(bytes.clone()), true) {
            Ok(v) => v,
            Err(e) => {
                eprintln!("[inknote] xlsx 样式解析失败，回退纯数据模式: {e}");
                calamine_from_bytes(name, bytes)?
            }
        },
        _ => calamine_from_bytes(name, bytes)?,
    };

    if sheets.iter().all(|s| s.rows.is_empty()) {
        return Err("这个文件里没有读到任何数据".into());
    }

    Ok(TableImport {
        path: String::new(),
        name: name.to_string(),
        ext,
        sheets,
        truncated,
        merged: Vec::new(),
    })
}

/* ---------------- xlsx（带样式） ---------------- */

fn read_xlsx_path(path: &Path) -> Result<(Vec<Sheet>, bool), String> {
    let file = std::fs::File::open(path).map_err(|e| format!("打开文件失败: {e}"))?;
    read_xlsx_reader(file, true)
}

fn read_xlsx_reader<R: std::io::Read + std::io::Seek>(reader: R, eager: bool) -> Result<(Vec<Sheet>, bool), String> {
    // 解析第三方文件必须防 panic：一个畸形的工作簿不该把整个应用带走
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let book = umya_spreadsheet::reader::xlsx::read_reader(reader, eager)
            .map_err(|e| format!("无法打开 Excel 文件: {e}"))?;
        sheets_from_book(&book)
    }));
    match result {
        Ok(v) => v,
        Err(_) => Err("Excel 样式解析失败（文件结构可能不受支持）".into()),
    }
}

fn sheets_from_book(book: &Workbook) -> Result<(Vec<Sheet>, bool), String> {
    let mut out = Vec::new();
    let mut truncated = false;
    // Excel 大量用 theme 色（theme="4" + tint），必须带主题解析，否则预览丢色
    let theme = book.theme();

    for ws in book.get_sheet_collection() {
        // 隐藏 / 深度隐藏的工作表在 Excel 里就看不到，预览也不该冒出来
        if !matches!(ws.state(), umya_spreadsheet::structs::SheetStateValues::Visible) {
            continue;
        }
        let (hcol, hrow) = ws.get_highest_column_and_row();
        let cols = (hcol as usize).min(MAX_COLS);
        let rows_n = (hrow as usize).min(MAX_ROWS);
        if cols == 0 || rows_n == 0 {
            out.push(Sheet {
                name: ws.get_name().to_string(),
                ..Default::default()
            });
            continue;
        }
        if hrow as usize > MAX_ROWS || hcol as usize > MAX_COLS {
            truncated = true;
        }

        let mut rows: Vec<Vec<CellDto>> = vec![vec![CellDto::default(); cols]; rows_n];
        // 0 号固定为“无样式”，前端据此判断默认样式
        let mut styles: Vec<CellStyle> = vec![CellStyle::default()];
        let mut style_idx: HashMap<CellStyle, u16> = HashMap::new();
        style_idx.insert(CellStyle::default(), 0);

        for cell in ws.get_cells() {
            let c = cell.coordinate().get_col_num() as usize;
            let r = cell.coordinate().get_row_num() as usize;
            if c == 0 || r == 0 || c > cols || r > rows_n {
                continue;
            }
            let text = cell_text(cell);
            let cs = style_of(cell.style(), theme);
            if text.is_empty() && cs == CellStyle::default() {
                continue;
            }
            let sidx = match style_idx.get(&cs) {
                Some(i) => *i,
                None => {
                    styles.push(cs.clone());
                    let i = (styles.len() - 1) as u16;
                    style_idx.insert(cs, i);
                    i
                }
            };
            rows[r - 1][c - 1] = CellDto { v: text, s: sidx };
        }

        // 条件格式（如“休”字标绿）：把命中的底色/字色叠加到单元格样式上
        apply_conditional_formatting(ws, &mut rows, &mut styles, &mut style_idx, cols, rows_n, theme);

        // 去掉整行空白
        while rows.last().map(|row| row.iter().all(|c| c.v.is_empty() && c.s == 0)).unwrap_or(false) {
            rows.pop();
        }

        let merges = ws
            .get_merge_cells()
            .iter()
            .filter_map(|r| parse_range(&r.range()))
            .filter(|m| m[0] < rows_n as u32 && m[1] < cols as u32)
            .collect();

        let mut widths = Vec::with_capacity(cols);
        for i in 0..cols {
            let letter = col_letter(i as u32 + 1);
            let w = ws
                .get_column_dimension(&letter)
                .map(|d| (d.get_width() * 7.0 + 6.0).round() as u32)
                .unwrap_or(0);
            widths.push(w.clamp(24, 420));
        }

        let mut heights = Vec::with_capacity(rows_n);
        // 同时收集隐藏行：Excel 里隐藏（或被筛选掉）的行，预览里也必须不显示
        let mut hidden_rows = Vec::new();
        for i in 1..=rows_n as u32 {
            if let Some(d) = ws.get_row_dimension(&i) {
                if d.hidden() { hidden_rows.push(i - 1); }
                let h = (d.get_height() * 96.0 / 72.0).round() as u32;
                heights.push(h.clamp(0, 300));
            } else {
                heights.push(0);
            }
        }

        // 隐藏列：列维度里的每一项对应一个列号（umya 已把 min/max 区间展开）
        let mut hidden_cols = Vec::new();
        for d in ws.get_column_dimensions() {
            if !d.hidden() { continue; }
            let c = d.col_num() as usize;
            if c >= 1 && c <= cols { hidden_cols.push((c - 1) as u32); }
        }
        hidden_cols.sort_unstable();
        hidden_cols.dedup();

        out.push(Sheet {
            name: ws.get_name().to_string(),
            rows,
            cols,
            styles,
            merges,
            widths,
            heights,
            hidden_rows,
            hidden_cols,
        });
    }
    Ok((out, truncated))
}

fn apply_conditional_formatting(
    ws: &umya_spreadsheet::Worksheet,
    rows: &mut [Vec<CellDto>],
    styles: &mut Vec<CellStyle>,
    style_idx: &mut HashMap<CellStyle, u16>,
    cols: usize,
    rows_n: usize,
    theme: &umya_spreadsheet::structs::drawing::Theme,
) {
    use umya_spreadsheet::structs::ConditionalFormatValues as CF;

    for cf in ws.get_conditional_formatting_collection() {
        let sqref = cf.get_sequence_of_references().get_sqref();
        let mut targets: Vec<(usize, usize)> = Vec::new();
        for part in sqref.split_whitespace() {
            if let Some(m) = parse_range(part) {
                for r in m[0]..=m[2] {
                    for c in m[1]..=m[3] {
                        targets.push((r as usize, c as usize));
                    }
                }
            }
        }
        if targets.is_empty() {
            continue;
        }
        // 同一值在选区里出现几次（Excel 的“唯一值/重复值”就是按这个判断）
        let mut freq: HashMap<String, usize> = HashMap::new();
        for (r, c) in &targets {
            if *r < rows_n && *c < cols {
                let v = rows[*r][*c].v.trim().to_string();
                if !v.is_empty() {
                    *freq.entry(v).or_insert(0) += 1;
                }
            }
        }
        for rule in cf.get_conditional_collection() {
            let Some(st) = rule.get_style() else { continue };
            let over = style_of(st, theme);
            if over.bg.is_empty() && over.color.is_empty() {
                continue;
            }
            let f1 = rule
                .get_formula()
                .map(|f| f.get_address_str())
                .unwrap_or_default();
            let text = {
                let t = rule.get_text().to_string();
                if t.is_empty() {
                    first_literal(&f1)
                } else {
                    t
                }
            };
            let kind = rule.get_type().clone();
            let op = rule.get_operator().clone();
            for (r, c) in &targets {
                if *r >= rows_n || *c >= cols {
                    continue;
                }
                let cell = &rows[*r][*c];
                let val = cell.v.clone();
                let trimmed = val.trim();
                let hit = match kind {
                    CF::ContainsText => !text.is_empty() && val.contains(&text),
                    CF::NotContainsText => !text.is_empty() && !val.contains(&text),
                    CF::BeginsWith => !text.is_empty() && val.starts_with(&text),
                    CF::EndsWith => !text.is_empty() && val.ends_with(&text),
                    CF::CellIs => cell_is_match(&op, &f1, &val),
                    CF::UniqueValues => !trimmed.is_empty() && freq.get(trimmed).copied().unwrap_or(0) == 1,
                    CF::DuplicateValues => freq.get(trimmed).copied().unwrap_or(0) > 1,
                    CF::ContainsBlanks => trimmed.is_empty(),
                    CF::NotContainsBlanks => !trimmed.is_empty(),
                    _ => false,
                };
                if !hit {
                    continue;
                }
                let mut merged = styles
                    .get(cell.s as usize)
                    .cloned()
                    .unwrap_or_default();
                if !over.bg.is_empty() {
                    merged.bg = over.bg.clone();
                }
                if !over.color.is_empty() {
                    merged.color = over.color.clone();
                }
                if over.bold {
                    merged.bold = true;
                }
                let sidx = match style_idx.get(&merged) {
                    Some(i) => *i,
                    None => {
                        styles.push(merged.clone());
                        let i = (styles.len() - 1) as u16;
                        style_idx.insert(merged, i);
                        i
                    }
                };
                rows[*r][*c].s = sidx;
            }
        }
    }
}

/// 从条件格式公式里取出第一个字符串字面量：SEARCH("休",A1) → 休
fn first_literal(formula: &str) -> String {
    let mut out = String::new();
    let mut chars = formula.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '"' {
            let mut s = String::new();
            while let Some(&n) = chars.peek() {
                chars.next();
                if n == '"' {
                    if chars.peek() == Some(&'"') {
                        chars.next();
                        s.push('"');
                        continue;
                    }
                    break;
                }
                s.push(n);
            }
            if !s.is_empty() {
                out = s;
                break;
            }
        }
    }
    out
}

fn cell_is_match(
    op: &umya_spreadsheet::structs::ConditionalFormattingOperatorValues,
    formula: &str,
    val: &str,
) -> bool {
    use umya_spreadsheet::structs::ConditionalFormattingOperatorValues as OP;
    let rhs = formula.trim().trim_matches('"');
    let a = val.trim();
    if a.is_empty() || rhs.is_empty() {
        return false;
    }
    if let (Ok(x), Ok(y)) = (a.replace(',', "").parse::<f64>(), rhs.replace(',', "").parse::<f64>()) {
        return match op {
            OP::Equal => (x - y).abs() < 1e-9,
            OP::NotEqual => (x - y).abs() >= 1e-9,
            OP::GreaterThan => x > y,
            OP::GreaterThanOrEqual => x >= y,
            OP::LessThan => x < y,
            OP::LessThanOrEqual => x <= y,
            _ => false,
        };
    }
    match op {
        OP::Equal => a == rhs,
        OP::NotEqual => a != rhs,
        OP::ContainsText => a.contains(rhs),
        OP::NotContains => !a.contains(rhs),
        OP::BeginsWith => a.starts_with(rhs),
        OP::EndsWith => a.ends_with(rhs),
        _ => false,
    }
}

/// 单元格显示值：交给 umya 的数字格式引擎，严格按 Excel 里设置的格式渲染。
/// 以前这里手写日期/百分比判断，导致「月日被显示成年月日」「星期变成序列号」等问题；
/// 库内置 dddd→星期名、m/d→月日、0.00%→百分比、货币/千分位/科学计数等全套格式码。
fn cell_text(cell: &umya_spreadsheet::Cell) -> String {
    // 中文 Excel 用 aaaa / aaa 作星期格式码（显示「星期三」/「周三」），
    // umya 的格式引擎不认识，会原样吐出 "aaaa"。这里按序列号自己算中文星期。
    if let Some(code) = cell.style().number_format().map(|f| f.get_format_code().to_string()) {
        let lc = code.to_lowercase();
        if lc.contains("aaaa") || lc.contains("aaa") {
            if let Some(serial) = cell.value_number() {
                if let Some(wd) = excel_weekday_cn(serial) {
                    // 表格预览列窄（尤其「适应」模式会缩放），统一用简称「周五」避免被省略号截断
                    return wd.short.to_string();
                }
            }
        }
    }
    let v = cell.formatted_value();
    if !v.is_empty() { return v; }
    // 格式化引擎对某些极特殊的格式码可能返回空，退回原始值，绝不丢数据
    cell.value().to_string()
}

struct WeekdayCn { full: &'static str, short: &'static str }

/// Excel 1900 日期系统 → 中文星期。
/// 注意：Excel 把 1900 当闰年（多出 2/29 这个假日期，序列 60），且它认为序列 1 = 1900-01-01 是「星期日」
/// （历史上 1900-01-01 其实是周一，Excel 的 bug）。由此统一规律：Excel 里序列 n 的星期索引（周日=0）恒为
/// (n-1) mod 7 —— 对 n≥61 和 n<60 都成立（1900 闰年 bug 已被序列号本身吸收）。
/// 考勤表的星期行正是 `=WEEKDAY(日期)` 返回 1..7 再套中文日期格式 aaaa 显示，所以必须按 Excel 规则算，
/// 不能按真实历史日历「1900-01-01=周一」算，否则整行错一天（把周日算成周一）。
fn excel_weekday_cn(serial: f64) -> Option<WeekdayCn> {
    if !(1.0..=80000.0).contains(&serial) { return None; }
    let idx = ((serial.trunc() as i64 - 1).rem_euclid(7)) as usize; // 0=周日
    const FULL: [&str; 7] = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];
    const SHORT: [&str; 7] = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
    Some(WeekdayCn { full: FULL[idx], short: SHORT[idx] })
}

fn style_of(
    st: &umya_spreadsheet::Style,
    theme: &umya_spreadsheet::structs::drawing::Theme,
) -> CellStyle {
    let mut out = CellStyle::default();

    // 填充色先算：字体白/黑要不要保留，取决于底色
    if let Some(fill) = st.get_fill() {
        if let Some(pf) = fill.get_pattern_fill() {
            if matches!(pf.get_pattern_type(), umya_spreadsheet::structs::PatternValues::Solid) {
                // 普通单元格的实色在 fgColor；条件格式（dxf）里常放在 bgColor
                let mut h = pf
                    .get_foreground_color()
                    .map(|c| hex_color(c, theme))
                    .unwrap_or_default();
                if h.is_empty() {
                    h = pf
                        .get_background_color()
                        .map(|c| hex_color(c, theme))
                        .unwrap_or_default();
                }
                if !h.is_empty() && h != "#FFFFFF" {
                    out.bg = h;
                }
            }
        }
    }

    if let Some(font) = st.get_font() {
        out.bold = font.get_bold();
        out.italic = font.get_italic();
        out.strike = font.get_strikethrough();
        // font.underline() 直接读 EnumValue 默认值，未设置时会误报 single；val() 才区分
        out.underline = !matches!(
            font.font_underline().val(),
            umya_spreadsheet::structs::UnderlineValues::None
        );
        let size = font.get_size();
        if size > 0.0 && (size - 11.0).abs() > 0.01 {
            out.size = (size * 96.0 / 72.0).round() as u32;
        }
        let c = hex_color(font.get_color(), theme);
        // 默认黑字不必写；白字只有在有底色时才写（蓝底白字必须保住）
        if !c.is_empty() && c != "#000000" && (c != "#FFFFFF" || !out.bg.is_empty()) {
            out.color = c;
        }
    }

    if let Some(al) = st.get_alignment() {
        out.align = match al.get_horizontal() {
            umya_spreadsheet::structs::HorizontalAlignmentValues::Center => "center",
            umya_spreadsheet::structs::HorizontalAlignmentValues::CenterContinuous => "center",
            umya_spreadsheet::structs::HorizontalAlignmentValues::Right => "right",
            umya_spreadsheet::structs::HorizontalAlignmentValues::Left => "left",
            umya_spreadsheet::structs::HorizontalAlignmentValues::Justify => "left",
            _ => "",
        }
        .to_string();
        out.valign = match al.get_vertical() {
            umya_spreadsheet::structs::VerticalAlignmentValues::Top => "top",
            umya_spreadsheet::structs::VerticalAlignmentValues::Center => "middle",
            umya_spreadsheet::structs::VerticalAlignmentValues::Bottom => "bottom",
            _ => "",
        }
        .to_string();
        out.wrap = al.get_wrap_text();
    }
    if let Some(bd) = st.get_borders() {
        use umya_spreadsheet::structs::BorderStyleValues as BS;
        out.border = !matches!(bd.get_left().get_style(), BS::None)
            || !matches!(bd.get_right().get_style(), BS::None)
            || !matches!(bd.get_top().get_style(), BS::None)
            || !matches!(bd.get_bottom().get_style(), BS::None);
    }
    out
}

/// 取 #RRGGBB；支持显式 rgb / 主题色（含 tint）/ indexed 色
fn hex_color(
    c: &umya_spreadsheet::Color,
    theme: &umya_spreadsheet::structs::drawing::Theme,
) -> String {
    let s = c.argb_with_theme(theme);
    let s = s.trim_start_matches('#').to_uppercase();
    if s.len() >= 6 {
        return format!("#{}", &s[s.len() - 6..]);
    }
    // 少数老文件用 indexed 色，argb_with_theme 拿不到值
    const PAL: [&str; 16] = [
        "000000", "FFFFFF", "FF0000", "00FF00", "0000FF", "FFFF00", "FF00FF", "00FFFF",
        "000000", "FFFFFF", "FF0000", "00FF00", "0000FF", "FFFF00", "FF00FF", "00FFFF",
    ];
    let idx = c.get_indexed() as usize;
    if idx < PAL.len() {
        return format!("#{}", PAL[idx]);
    }
    String::new()
}

fn parse_range(r: &str) -> Option<[u32; 4]> {
    let mut it = r.split(':');
    let a = coord_to_rc(it.next()?)?;
    let b = coord_to_rc(it.next().unwrap_or(""))?;
    Some([a.0.min(b.0), a.1.min(b.1), a.0.max(b.0), a.1.max(b.1)])
}

fn coord_to_rc(s: &str) -> Option<(u32, u32)> {
    let s = s.trim().replace('$', "");
    let idx = s.find(|c: char| c.is_ascii_digit())?;
    let (letters, digits) = s.split_at(idx);
    if letters.is_empty() || digits.is_empty() {
        return None;
    }
    let col = letters
        .chars()
        .fold(0u32, |acc, ch| acc * 26 + (ch.to_ascii_uppercase() as u32 - 64));
    let row: u32 = digits.parse().ok()?;
    Some((row - 1, col - 1))
}

fn col_letter(mut n: u32) -> String {
    let mut s = String::new();
    while n > 0 {
        let r = ((n - 1) % 26) as u8;
        s.insert(0, (b'A' + r) as char);
        n = (n - 1) / 26;
    }
    s
}

/* ---------------- xls / ods（仅数据） ---------------- */

fn calamine_sheets(path: &Path) -> Result<(Vec<Sheet>, bool), String> {
    let mut wb = open_workbook_auto(path).map_err(|e| format!("无法打开表格文件: {e}"))?;
    let names = wb.sheet_names().to_owned();
    if names.is_empty() {
        return Err("表格里没有工作表".into());
    }
    let mut sheets = Vec::new();
    let mut truncated = false;
    for name in names {
        let range = wb
            .worksheet_range(&name)
            .map_err(|e| format!("读取工作表 {name} 失败: {e}"))?;
        let rows: Vec<Vec<CellDto>> = range
            .rows()
            .take(MAX_ROWS)
            .map(|r| {
                r.iter()
                    .take(MAX_COLS)
                    .map(|c| CellDto { v: fmt_cell(c), s: 0 })
                    .collect()
            })
            .collect();
        let (rows, cut) = trim_rows(rows);
        truncated |= cut;
        let cols = rows.iter().map(|r| r.len()).max().unwrap_or(0);
        sheets.push(Sheet {
            name,
            rows,
            cols,
            ..Default::default()
        });
    }
    Ok((sheets, truncated))
}

fn calamine_from_bytes(name: &str, bytes: Vec<u8>) -> Result<(Vec<Sheet>, bool), String> {
    let mut wb = calamine::open_workbook_auto_from_rs(Cursor::new(bytes))
        .map_err(|e| format!("无法解析表格文件（{name}）: {e}"))?;
    let names = wb.sheet_names().to_owned();
    let mut sheets = Vec::new();
    let mut truncated = false;
    for n in names {
        let range = wb.worksheet_range(&n).map_err(|e| format!("读取工作表 {n} 失败: {e}"))?;
        let rows: Vec<Vec<CellDto>> = range
            .rows()
            .take(MAX_ROWS)
            .map(|r| {
                r.iter()
                    .take(MAX_COLS)
                    .map(|c| CellDto { v: fmt_cell(c), s: 0 })
                    .collect()
            })
            .collect();
        let (rows, cut) = trim_rows(rows);
        truncated |= cut;
        let cols = rows.iter().map(|r| r.len()).max().unwrap_or(0);
        sheets.push(Sheet { name: n, rows, cols, ..Default::default() });
    }
    Ok((sheets, truncated))
}

fn trim_rows(mut rows: Vec<Vec<CellDto>>) -> (Vec<Vec<CellDto>>, bool) {
    let mut cut = false;
    for r in rows.iter_mut() {
        while r.last().map(|c| c.v.is_empty()).unwrap_or(false) {
            r.pop();
        }
        if r.len() > MAX_COLS {
            r.truncate(MAX_COLS);
            cut = true;
        }
    }
    while rows.last().map(|r| r.is_empty()).unwrap_or(false) {
        rows.pop();
    }
    (rows, cut)
}

fn fmt_cell(cell: &Data) -> String {
    match cell {
        Data::Empty => String::new(),
        Data::String(s) => s.trim_end().to_string(),
        Data::Float(f) => {
            if f.fract().abs() < 1e-9 && f.abs() < 1e15 {
                format!("{}", *f as i64)
            } else {
                let s = format!("{f:.4}");
                s.trim_end_matches('0').trim_end_matches('.').to_string()
            }
        }
        Data::Int(i) => i.to_string(),
        Data::Bool(b) => if *b { "TRUE".into() } else { "FALSE".into() },
        Data::DateTime(dt) => dt
            .as_datetime()
            .map(|d| {
                if d.time() == chrono::NaiveTime::MIN {
                    d.format("%Y-%m-%d").to_string()
                } else {
                    d.format("%Y-%m-%d %H:%M").to_string()
                }
            })
            .unwrap_or_else(|| format!("{dt}")),
        Data::DateTimeIso(s) => s.clone(),
        Data::DurationIso(s) => s.clone(),
        Data::Error(e) => format!("#{e:?}"),
    }
}

/* ---------------- csv / tsv ---------------- */

pub fn decode_text(bytes: &[u8]) -> String {
    if let Ok(s) = std::str::from_utf8(bytes) {
        return s.trim_start_matches('\u{feff}').to_string();
    }
    let (cow, _, _) = encoding_rs::GB18030.decode(bytes);
    cow.trim_start_matches('\u{feff}').to_string()
}

fn text_sheet(bytes: Vec<u8>, ext: &str) -> Result<Sheet, String> {
    let text = decode_text(&bytes);
    let raw = if ext == "tsv" {
        parse_with(&text, b'\t')
    } else {
        parse_delimited(&text)
    };
    let rows: Vec<Vec<CellDto>> = raw
        .into_iter()
        .map(|r| r.into_iter().map(|v| CellDto { v, s: 0 }).collect())
        .collect();
    let (rows, _) = trim_rows(rows);
    let cols = rows.iter().map(|r| r.len()).max().unwrap_or(0);
    Ok(Sheet {
        name: "Sheet1".into(),
        rows,
        cols,
        ..Default::default()
    })
}

fn sniff_delimiter(text: &str) -> u8 {
    let sample: String = text.lines().take(8).collect::<Vec<_>>().join("\n");
    let mut best = (b',', 0usize);
    for ch in [b'\t', b',', b';', b'|'] {
        let count = sample.bytes().filter(|b| *b == ch).count();
        if count > best.1 {
            best = (ch, count);
        }
    }
    if best.1 == 0 {
        b'\t'
    } else {
        best.0
    }
}

fn parse_with(text: &str, delim: u8) -> Vec<Vec<String>> {
    let mut rdr = csv::ReaderBuilder::new()
        .has_headers(false)
        .flexible(true)
        .delimiter(delim)
        .from_reader(text.as_bytes());
    let mut rows = Vec::new();
    for rec in rdr.records().flatten() {
        rows.push(rec.iter().map(|s| s.trim_end().to_string()).collect::<Vec<_>>());
    }
    if rows.is_empty() {
        rows = text
            .lines()
            .filter(|l| !l.trim().is_empty())
            .map(|l| l.split(delim as char).map(|s| s.to_string()).collect())
            .collect();
    }
    rows
}

pub fn parse_delimited(text: &str) -> Vec<Vec<String>> {
    if text.trim().is_empty() {
        return Vec::new();
    }
    parse_with(text, sniff_delimiter(text))
}

pub fn parse_delimited_cells(text: &str) -> Vec<Vec<CellDto>> {
    parse_delimited(text)
        .into_iter()
        .map(|r| r.into_iter().map(|v| CellDto { v, s: 0 }).collect())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn real_attendance_keeps_display_format_and_hidden_rows() {
        let p = r"C:/Users/Administrator/AppData/Roaming/com.inknote.app/assets/7a769377ccce6740bce9.xlsx";
        if !std::path::Path::new(p).exists() { return; }
        let t = import(std::path::Path::new(p)).unwrap();
        let sh = &t.sheets[0];
        println!("sheet={} hidden_rows={:?} hidden_cols={:?}", sh.name, sh.hidden_rows, sh.hidden_cols);
        let has_month_day = sh.rows.iter().flat_map(|r| r.iter()).any(|c| c.v == "1/1");
        assert!(has_month_day, "m/d 格式的日期应显示为月日 1/1，而不是年月日");
        assert!(!sh.hidden_rows.is_empty(), "隐藏行应被读取并传给前端");
    }

    #[test]
    fn chinese_weekday_format_code() {
        // aaaa 是中文 Excel 的星期格式码，umya 引擎不认识，需自己按序列号算
        // 44999 对应 umya 引擎的 dddd => Tuesday，这里应得星期二
        let w = excel_weekday_cn(44999.0).unwrap();
        assert_eq!(w.full, "星期二");
        assert_eq!(w.short, "周二");
        // cell_text 统一输出简称，避免窄列截断（用 full/short 结构仍保留以便其它场景取用）
        assert_eq!(
            umya_spreadsheet::helper::number_format::to_formatted_string("44999", "dddd"),
            "Tuesday", "引擎参照"
        );
        // Excel 把 1900 当闰年且认为序列 1（1900-01-01）是星期日：
        // 1→周日、2→周一、3→周二（考勤表 WEEKDAY() 返回值 1..7 靠这条规律显示成中文星期）
        assert_eq!(excel_weekday_cn(1.0).unwrap().full, "星期日");
        assert_eq!(excel_weekday_cn(2.0).unwrap().full, "星期一");
        assert_eq!(excel_weekday_cn(3.0).unwrap().full, "星期二");
        // 2026-12-01（周二，序列 46357）与 12-06（周日，序列 46362）
        assert_eq!(excel_weekday_cn(46357.0).unwrap().short, "周二");
        assert_eq!(excel_weekday_cn(46362.0).unwrap().short, "周日");
    }

    #[test]
    fn format_engine_renders_month_day_and_weekday() {
        // 直接验证格式化引擎：月日 / 星期 / 百分比都不应退化成序列号
        assert_eq!(
            umya_spreadsheet::helper::number_format::to_formatted_string("44999", "m/d;@"),
            "3/14"
        );
        assert_eq!(
            umya_spreadsheet::helper::number_format::to_formatted_string("44999", "dddd"),
            "Tuesday"
        );
    }
}
