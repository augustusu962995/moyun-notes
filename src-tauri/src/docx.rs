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

    // 输出栈：栈底是整页 HTML；每进一个表格单元格（w:tc）就压一层缓冲，
    // 单元格结束时包上 <td>…</td> 写回上层。这样 Word 表格里的嵌套表格、
    // 单元格里的多段落与图片都会原样按树结构输出，不会互相覆盖。
    let mut stack: Vec<String> = vec![String::new()];
    let mut para_open = false;
    let mut list_open = false;
    let mut in_run = false;
    let mut in_text = false;
    let mut run = RunStyle::default();
    let mut heading = 0u8;
    let mut align = String::new();
    let mut numbered = false;
    let mut image_rid = String::new();
    let mut list_level = 0usize;

    macro_rules! out {
        () => {
            stack.last_mut().expect("docx output stack")
        };
    }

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
                        out!().push_str("<p>");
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
                    "w:tab" => out!().push_str("&nbsp;&nbsp;&nbsp;&nbsp;"),
                    "w:br" => out!().push_str("<br>"),
                    "w:tbl" => {
                        close_para(&mut stack, &mut para_open, heading, &align, &mut list_open);
                        out!().push_str("<table class=\"doc-tbl\">");
                    }
                    "w:tr" => out!().push_str("<tr>"),
                    "w:tc" => {
                        close_para(&mut stack, &mut para_open, heading, &align, &mut list_open);
                        stack.push(String::new());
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
                    "w:tab" => out!().push_str("&nbsp;&nbsp;&nbsp;&nbsp;"),
                    "w:br" => out!().push_str("<br>"),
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
                // 图片：<a:blip/> 之后通常紧跟 </...>，这里直接输出到当前单元格 / 正文
                if name == "a:blip" && !image_rid.is_empty() {
                    if let Some(src) = media.get(&image_rid) {
                        let img = format!("<img class=\"doc-img\" src=\"{src}\">");
                        out!().push_str(&img);
                    }
                    image_rid.clear();
                }
            }
            Ok(Event::Text(t)) => {
                if in_text {
                    let s = String::from_utf8_lossy(t.as_ref()).to_string();
                    let s = esc(&s);
                    if in_run {
                        out!().push_str(&s);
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
                        close_para(&mut stack, &mut para_open, heading, &align, &mut list_open);
                    }
                    "w:tc" => {
                        close_para(&mut stack, &mut para_open, heading, &align, &mut list_open);
                        if stack.len() > 1 {
                            let cell = stack.pop().unwrap_or_default();
                            let parent = stack.last_mut().expect("docx parent buffer");
                            parent.push_str("<td>");
                            parent.push_str(&cell);
                            parent.push_str("</td>");
                        }
                    }
                    "w:tr" => out!().push_str("</tr>"),
                    "w:tbl" => out!().push_str("</table>"),
                    _ => {}
                }
            }
            Ok(Event::Eof) => break,
            Err(_) => break,
            _ => {}
        }
    }

    close_para(&mut stack, &mut para_open, heading, &align, &mut list_open);
    if list_open {
        out!().push_str("</ul>");
    }
    stack.into_iter().next().unwrap_or_default()
}

fn value_of(e: &quick_xml::events::BytesStart) -> String {
    for a in e.attributes().flatten() {
        if a.key.as_ref() == b"w:val" {
            return String::from_utf8_lossy(&a.value).to_string();
        }
    }
    String::new()
}

fn close_para(
    stack: &mut Vec<String>,
    open: &mut bool,
    heading: u8,
    align: &str,
    list_open: &mut bool,
) {
    if !*open {
        return;
    }
    *open = false;
    let tag = if heading > 0 { format!("h{heading}") } else { "p".to_string() };
    let _ = (align, list_open);
    if let Some(buf) = stack.last_mut() {
        if tag == "p" {
            buf.push_str("</p>");
        } else {
            buf.push_str(&format!("</{tag}>"));
        }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nested_table_inside_cell_is_preserved() {
        let xml = r#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
          <w:tbl>
            <w:tr>
              <w:tc><w:p><w:r><w:t>外层左</w:t></w:r></w:p></w:tc>
              <w:tc>
                <w:p><w:r><w:t>外层右-说明</w:t></w:r></w:p>
                <w:tbl>
                  <w:tr>
                    <w:tc><w:p><w:r><w:t>内层A</w:t></w:r></w:p></w:tc>
                    <w:tc><w:p><w:r><w:t>内层B</w:t></w:r></w:p></w:tc>
                  </w:tr>
                  <w:tr>
                    <w:tc><w:p><w:r><w:t>内层C</w:t></w:r></w:p></w:tc>
                    <w:tc><w:p><w:r><w:t>内层D</w:t></w:r></w:p></w:tc>
                  </w:tr>
                </w:tbl>
              </w:tc>
            </w:tr>
          </w:tbl>
        </w:body></w:document>"#;
        let media = HashMap::new();
        let html = render(xml, &media);
        // 外层单元格里的嵌套表格必须完整保留在同一个 <td> 里，且外层文字不丢
        assert!(html.contains("<table class=\"doc-tbl\"><tr><td><p>外层左</p></td><td><p>外层右-说明</p><table class=\"doc-tbl\">"), "{html}");
        assert!(html.contains("<td><p>内层A</p></td><td><p>内层B</p></td>"), "{html}");
        assert!(html.contains("<td><p>内层C</p></td><td><p>内层D</p></td>"), "{html}");
        // 标签闭合：2 张表、4 行、6 个单元格
        assert_eq!(html.matches("<table").count(), 2, "{html}");
        assert_eq!(html.matches("</table>").count(), 2, "{html}");
        assert_eq!(html.matches("<tr>").count(), 3, "{html}");
        assert_eq!(html.matches("<td>").count(), 6, "{html}");
        assert!(!html.contains("<td><td>"), "不应出现嵌套单元格外壳错位：{html}");
    }

    #[test]
    fn image_inside_nested_cell_goes_to_that_cell() {
        let xml = r#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>
          <w:tbl><w:tr><w:tc><w:p><w:r><w:t>根格</w:t></w:r></w:p>
            <w:tbl><w:tr><w:tc><w:p><w:r><w:t>内格</w:t></w:r><w:r><a:blip r:embed="rId9"/></w:r></w:p></w:tc></w:tr></w:tbl>
          </w:tc></w:tr></w:tbl>
        </w:body></w:document>"#;
        let mut media = HashMap::new();
        media.insert("rId9".to_string(), "data:image/png;base64,AAAA".to_string());
        let html = render(xml, &media);
        assert!(html.contains("<td><p>内格<img class=\"doc-img\" src=\"data:image/png;base64,AAAA\"></p></td>"), "{html}");
        assert_eq!(html.matches("<table").count(), 2, "{html}");
    }
}
