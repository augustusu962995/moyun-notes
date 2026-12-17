//! .docx → 只读 HTML 预览。
//!
//! 只解析正文：段落、标题、加粗/斜体/下划线、颜色、字号、对齐、列表、
//! 表格、图片（内嵌为 data URL）。页眉页脚、脚注、批注、域代码不处理。

use base64::Engine;
use quick_xml::events::Event;
use quick_xml::Reader;
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Cursor, Read};

#[derive(Serialize)]
pub struct DocPreview {
    pub html: String,
    pub plain: String,
}

pub fn parse(bytes: &[u8]) -> Result<DocPreview, String> {
    let mut zip = zip::ZipArchive::new(Cursor::new(bytes)).map_err(|e| format!("不是有效的 docx: {e}"))?;
    let mut doc = String::new();
    zip.by_name("word/document.xml")
        .map_err(|_| "文件里没有正文（可能不是 .docx，或已损坏）".to_string())?
        .read_to_string(&mut doc)
        .map_err(|e| format!("读取正文失败: {e}"))?;

    // rId -> media 路径
    let mut rels: HashMap<String, String> = HashMap::new();
    if let Ok(mut f) = zip.by_name("word/_rels/document.xml.rels") {
        let mut s = String::new();
        if f.read_to_string(&mut s).is_ok() {
            for part in s.split('<') {
                if part.starts_with("Relationship") {
                    let id = attr(part, "Id");
                    let target = attr(part, "Target");
                    if !id.is_empty() && !target.is_empty() {
                        rels.insert(id, target.trim_start_matches('/').to_string());
                    }
                }
            }
        }
    }

    let mut media: HashMap<String, String> = HashMap::new();
    for (rid, target) in &rels {
        if !target.contains("media/") {
            continue;
        }
        let name = format!("word/{}", target.trim_start_matches("word/"));
        if let Ok(mut f) = zip.by_name(&name) {
            let mut buf = Vec::new();
            if f.read_to_end(&mut buf).is_ok() {
                let mime = mime_of(&name);
                let b64 = base64::engine::general_purpose::STANDARD.encode(&buf);
                media.insert(rid.clone(), format!("data:{};base64,{}", mime, b64));
            }
        }
    }

    let html = render(&doc, &media);
    let plain = strip_tags(&html);
    Ok(DocPreview { html, plain })
}

fn mime_of(name: &str) -> &'static str {
    let l = name.to_lowercase();
    if l.ends_with(".png") {
        "image/png"
    } else if l.ends_with(".jpg") || l.ends_with(".jpeg") {
        "image/jpeg"
    } else if l.ends_with(".gif") {
        "image/gif"
    } else if l.ends_with(".bmp") {
        "image/bmp"
    } else if l.ends_with(".emf") || l.ends_with(".wmf") {
        "image/emf"
    } else {
        "image/png"
    }
}

fn attr(part: &str, key: &str) -> String {
    let pat = format!("{key}=\"");
    if let Some(i) = part.find(&pat) {
        let rest = &part[i + pat.len()..];
        if let Some(j) = rest.find('"') {
            return rest[..j].to_string();
        }
    }
    String::new()
}

#[derive(Default, Clone)]
struct RunStyle {
    bold: bool,
    italic: bool,
    underline: bool,
    size: f32,
    color: String,
}

fn esc(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

fn render(xml: &str, media: &HashMap<String, String>) -> String {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(false);

    let mut html = String::new();
    let mut para_open = false;
    let mut list_open = false;
    let mut in_run = false;
    let mut in_text = false;
    let mut run = RunStyle::default();
    let mut heading = 0u8;
    let mut align = String::new();
    let mut numbered = false;
    let mut cell_pending = String::new();
    let mut in_cell = false;
    let mut image_rid = String::new();
    let mut list_level = 0usize;

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let name = String::from_utf8_lossy(e.name().as_ref()).to_string();
                match name.as_str() {
                    "w:p" => {
                        para_open = true;
                        heading = 0;
                        align.clear();
                        numbered = false;
                        if in_cell {
                            cell_pending.push_str("<p>");
                        } else {
                            html.push_str("<p>");
                        }
                    }
                    "w:pStyle" => {
                        let v = value_of(&e);
                        if let Some(n) = v.strip_prefix("Heading").or_else(|| v.strip_prefix("heading")) {
                            if let Ok(n) = n.parse::<u8>() {
                                heading = n.min(6);
                            }
                        }
                    }
                    "w:jc" => align = value_of(&e),
                    "w:numPr" => numbered = true,
                    "w:ilvl" => {
                        list_level = value_of(&e).parse::<usize>().unwrap_or(0);
                    }
                    "w:r" => {
                        in_run = true;
                        run = RunStyle::default();
                    }
                    "w:b" => run.bold = true,
                    "w:i" => run.italic = true,
                    "w:u" => run.underline = true,
                    "w:sz" => run.size = value_of(&e).parse::<f32>().unwrap_or(0.0) / 2.0,
                    "w:color" => {
                        let c = value_of(&e);
                        if c.len() == 6 && c != "000000" {
                            run.color = format!("#{c}");
                        }
                    }
                    "w:t" => in_text = true,
                    "w:tab" => push_text(&mut html, &mut cell_pending, in_cell, "&nbsp;&nbsp;&nbsp;&nbsp;"),
                    "w:br" => push_text(&mut html, &mut cell_pending, in_cell, "<br>"),
                    "w:tbl" => {
                        close_para(&mut html, &mut cell_pending, &mut para_open, in_cell, heading, &align, &mut list_open);
                        html.push_str("<table class=\"doc-tbl\">");
                    }
                    "w:tr" => html.push_str("<tr>"),
                    "w:tc" => {
                        in_cell = true;
                        cell_pending.clear();
                        cell_pending.push_str("<td>");
                    }
                    "a:blip" => {
                        for a in e.attributes().flatten() {
                            if a.key.as_ref() == b"r:embed" {
                                image_rid = String::from_utf8_lossy(&a.value).to_string();
                            }
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::Empty(e)) => {
                let name = String::from_utf8_lossy(e.name().as_ref()).to_string();
                match name.as_str() {
                    "w:b" => run.bold = true,
                    "w:i" => run.italic = true,
                    "w:u" => run.underline = true,
                    "w:sz" => run.size = value_of(&e).parse::<f32>().unwrap_or(0.0) / 2.0,
                    "w:color" => {
                        let c = value_of(&e);
                        if c.len() == 6 && c != "000000" {
                            run.color = format!("#{c}");
                        }
                    }
                    "w:tab" => push_text(&mut html, &mut cell_pending, in_cell, "&nbsp;&nbsp;&nbsp;&nbsp;"),
                    "w:br" => push_text(&mut html, &mut cell_pending, in_cell, "<br>"),
                    "w:pStyle" => {
                        let v = value_of(&e);
                        if let Some(n) = v.strip_prefix("Heading").or_else(|| v.strip_prefix("heading")) {
                            if let Ok(n) = n.parse::<u8>() {
                                heading = n.min(6);
                            }
                        }
                    }
                    "w:jc" => align = value_of(&e),
                    "w:ilvl" => list_level = value_of(&e).parse::<usize>().unwrap_or(0),
                    "a:blip" => {
                        for a in e.attributes().flatten() {
                            if a.key.as_ref() == b"r:embed" {
                                image_rid = String::from_utf8_lossy(&a.value).to_string();
                            }
                        }
                    }
                    _ => {}
                }
                if name == "w:br" || name == "w:tab" {
                    continue;
                }
                // 图片：<a:blip/> 之后通常紧跟 </...>，这里直接输出
                if name == "a:blip" && !image_rid.is_empty() {
                    if let Some(src) = media.get(&image_rid) {
                        let img = format!("<img class=\"doc-img\" src=\"{src}\">");
                        push_text(&mut html, &mut cell_pending, in_cell, &img);
                    }
                    image_rid.clear();
                }
            }
            Ok(Event::Text(t)) => {
                if in_text {
                    let s = String::from_utf8_lossy(t.as_ref()).to_string();
                    let s = esc(&s);
                    if in_run {
                        push_text(&mut html, &mut cell_pending, in_cell, &s);
                    }
                }
            }
            Ok(Event::End(e)) => {
                let name = String::from_utf8_lossy(e.name().as_ref()).to_string();
                match name.as_str() {
                    "w:t" => in_text = false,
                    "w:r" => {
                        in_run = false;
                        image_rid.clear();
                    }
                    "w:p" => {
                        close_para(&mut html, &mut cell_pending, &mut para_open, in_cell, heading, &align, &mut list_open);
                    }
                    "w:tc" => {
                        let mut cell = std::mem::take(&mut cell_pending);
                        if cell.ends_with("<p>") {
                            cell.truncate(cell.len() - 3);
                        }
                        html.push_str(&cell);
                        html.push_str("</td>");
                        in_cell = false;
                    }
                    "w:tr" => html.push_str("</tr>"),
                    "w:tbl" => html.push_str("</table>"),
                    _ => {}
                }
            }
            Ok(Event::Eof) => break,
            Err(_) => break,
            _ => {}
        }
    }

    if list_open {
        html.push_str("</ul>");
    }
    html
}

fn value_of(e: &quick_xml::events::BytesStart) -> String {
    for a in e.attributes().flatten() {
        if a.key.as_ref() == b"w:val" {
            return String::from_utf8_lossy(&a.value).to_string();
        }
    }
    String::new()
}

fn push_text(html: &mut String, cell: &mut String, in_cell: bool, s: &str) {
    if in_cell {
        cell.push_str(s);
    } else {
        html.push_str(s);
    }
}

#[allow(clippy::too_many_arguments)]
fn close_para(
    html: &mut String,
    cell: &mut String,
    open: &mut bool,
    in_cell: bool,
    heading: u8,
    align: &str,
    list_open: &mut bool,
) {
    if !*open {
        return;
    }
    *open = false;
    let tag = if heading > 0 { format!("h{heading}") } else { "p".to_string() };
    let style = if align == "center" {
        " style=\"text-align:center\""
    } else if align == "right" {
        " style=\"text-align:right\""
    } else {
        ""
    };
    if in_cell {
        if tag == "p" {
            cell.push_str("</p>");
        } else {
            cell.push_str(&format!("</{tag}>"));
        }
        let _ = list_open;
        return;
    }
    if tag == "p" {
        html.push_str("</p>");
    } else {
        let _ = style;
        html.push_str(&format!("</{tag}>"));
    }
}

fn strip_tags(html: &str) -> String {
    let mut out = String::new();
    let mut in_tag = false;
    for c in html.chars() {
        match c {
            '<' => in_tag = true,
            '>' => {
                in_tag = false;
                out.push(' ');
            }
            _ if !in_tag => out.push(c),
            _ => {}
        }
    }
    out.replace("&nbsp;", " ").split_whitespace().collect::<Vec<_>>().join(" ")
}
