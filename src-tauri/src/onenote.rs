//! OneNote `.one` 源文件导入（MS-ONESTORE 修订存储 + MS-ONE 内容模型）。
//!
//! 只读解析 OneNote 2010 及以后桌面版保存的 `.one` 分区文件：
//!  * 修订存储：文件头 → 事务日志（已提交的节点数量）→ 文件节点列表 / 修订清单 / 对象组 → 属性集；
//!  * 内容模型：Section → Page → Outline / OutlineElement / RichText / Image / Table；
//!  * 输出按“页面 + 扁平内容块”组织，由前端转成墨云笔记的文本 / 表格 / 图片块。
//!
//! 不修改源文件；加密（带密码）的分区、`.onetoc2` 目录文件和旧版 2003-2007 二进制格式会返回明确提示。
//! 格式参考微软公开规范 [MS-ONESTORE] / [MS-ONE]。

use base64::Engine;
use serde::Serialize;
use std::collections::{HashMap, HashSet};

const ONE_TYPE: &str = "7b5c52e4-d88c-4da7-aeb1-5378d02996d3";
const TOC_TYPE: &str = "43ff2fa1-efd9-4c76-9ee2-10ea5722765f";
const REVISION_FORMAT: &str = "109add3f-911b-49f5-a5d0-1791edc8aed8";
const PACKAGE_FORMAT: &str = "638de92f-a6d4-4bc1-9a36-b3fc2511a5b7";
const LIST_MAGIC: u64 = 11_841_787_174_971_765_956;
const LIST_FOOTER: u64 = 10_070_635_646_201_084_491;
const NIL_OFFSET: u64 = u64::MAX;
const ZERO_EXT: &str = "00000000-0000-0000-0000-000000000000:0";
const MAX_FILE_BYTES: usize = 256 * 1024 * 1024;
const MAX_BLOCKS_PER_PAGE: usize = 800;
const MAX_TABLE_ROWS: usize = 200;
const MAX_TABLE_COLS: usize = 40;

// 规范化后的 JCID（MS-ONE 对象类型）
const J_SECTION: u32 = 0x0002_0007;
const J_PAGE: u32 = 0x0002_000B;
const J_OUTLINE: u32 = 0x0002_000C;
const J_OUTLINE_ELEMENT: u32 = 0x0002_000D;
const J_RICH_TEXT: u32 = 0x0002_000E;
const J_IMAGE: u32 = 0x0002_0011;
const J_OUTLINE_GROUP: u32 = 0x0002_0019;
const J_TABLE: u32 = 0x0002_0022;
const J_TABLE_ROW: u32 = 0x0002_0023;
const J_TABLE_CELL: u32 = 0x0002_0024;
const J_TITLE: u32 = 0x0002_002C;
const J_EMBEDDED_FILE: u32 = 0x0002_0035;
const J_PAGE_MANIFEST: u32 = 0x0002_0037;

// 常用属性 ID（去掉最高位布尔值标志后的 31 位）
const P_RICH_TEXT_UNICODE: u32 = 0x1C00_1C22;
const P_TEXT_EXTENDED_ASCII: u32 = 0x1C00_3498;
const P_CHILD_CONTENT: u32 = 0x2400_1C1F;
const P_CHILD_ELEMENT: u32 = 0x2400_1C20;
const P_CHILD_STRUCTURE: u32 = 0x2400_1D5F;
const P_CHILD_GRAPH: u32 = 0x2C00_1D63;
const P_LIST_NODES: u32 = 0x2400_1C26;
const P_NUMBER_LIST_FORMAT: u32 = 0x1C00_1C1A;
const P_LIST_RESTART: u32 = 0x1400_1CB7;
const P_CACHED_TITLE: u32 = 0x1C00_1CF3;
const P_CACHED_TITLE_FROM_PAGE: u32 = 0x1C00_1D3C;
const P_SECTION_DISPLAY_NAME: u32 = 0x1C00_349B;
const P_BOLD: u32 = 0x0800_1C04;
const P_ITALIC: u32 = 0x0800_1C05;
const P_UNDERLINE: u32 = 0x0800_1C06;
const P_STRIKETHROUGH: u32 = 0x0800_1C07;
const P_SUPERSCRIPT: u32 = 0x0800_1C08;
const P_SUBSCRIPT: u32 = 0x0800_1C09;
const P_FONT_SIZE: u32 = 0x1000_1C0B;
const P_WZ_HYPERLINK_URL: u32 = 0x1C00_1E20;
const P_IMAGE_FILENAME: u32 = 0x1C00_1DD7;
const P_IMAGE_ALT_TEXT: u32 = 0x1C00_1E58;
const P_PICTURE_CONTAINER: u32 = 0x2000_1C3F;
const P_WEB_PICTURE_CONTAINER: u32 = 0x2000_34C8;
const P_EMBEDDED_FILE_CONTAINER: u32 = 0x2000_1D9B;
const P_IS_TITLE_DATE: u32 = 0x0800_1CB5;
const P_IS_TITLE_TIME: u32 = 0x0800_1C87;
const P_PARAGRAPH_STYLE: u32 = 0x2000_342C;
const P_TEXT_RUN_INDEX: u32 = 0x1C00_1E12;
const P_TEXT_RUN_FORMATTING: u32 = 0x2400_1E13;

const CHILD_IDS: [u32; 3] = [P_CHILD_CONTENT, P_CHILD_ELEMENT, P_CHILD_STRUCTURE];
const PAGE_TRAVERSE_IDS: [u32; 4] = [P_CHILD_CONTENT, P_CHILD_ELEMENT, P_CHILD_STRUCTURE, P_CHILD_GRAPH];

#[derive(Serialize, Clone, Debug, Default)]
pub struct OneBlock {
    /// heading | paragraph | list_item | table | image | note
    pub kind: String,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub html: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ordered: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub level: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rows: Option<Vec<Vec<String>>>,
    /// 单元格里含嵌套表格时的结构化行：单元格为字符串或 `{ text, table }`（与在线表格 grid 数据同构）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rich_rows: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub asset: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub alt: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mime: Option<String>,
    /// 图片原始字节，不序列化给前端；由导入命令存入附件库后填 `asset`
    #[serde(skip)]
    pub raw_image: Option<Vec<u8>>,
}

#[derive(Serialize, Clone, Debug, Default)]
pub struct OnePage {
    pub title: String,
    pub blocks: Vec<OneBlock>,
    pub images: usize,
}

#[derive(Serialize, Clone, Debug, Default)]
pub struct OneDoc {
    pub title: String,
    pub pages: Vec<OnePage>,
    pub warnings: Vec<String>,
}

/// 识别位图格式（用于把内嵌图片存成附件）
pub fn image_kind(bytes: &[u8]) -> Option<(&'static str, &'static str)> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        Some(("png", "image/png"))
    } else if bytes.len() > 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF {
        Some(("jpg", "image/jpeg"))
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some(("gif", "image/gif"))
    } else if bytes.len() > 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some(("webp", "image/webp"))
    } else if bytes.len() > 2 && &bytes[0..2] == b"BM" {
        Some(("bmp", "image/bmp"))
    } else {
        None
    }
}

/* ============================ 二进制读取 ============================ */

struct Reader<'a> {
    data: &'a [u8],
    pos: usize,
    base: usize,
}

impl<'a> Reader<'a> {
    fn new(data: &'a [u8], base: usize) -> Self {
        Self { data, pos: 0, base }
    }
    fn tell(&self) -> usize {
        self.base + self.pos
    }
    fn remaining(&self) -> usize {
        self.data.len().saturating_sub(self.pos)
    }
    fn take(&mut self, n: usize) -> Result<&'a [u8], String> {
        if n > self.remaining() {
            return Err(format!(
                "OneNote 文件数据不完整（偏移 0x{:x} 需要 {} 字节，仅剩 {} 字节）",
                self.tell(),
                n,
                self.remaining()
            ));
        }
        let s = &self.data[self.pos..self.pos + n];
        self.pos += n;
        Ok(s)
    }
    fn skip(&mut self, n: usize) -> Result<(), String> {
        self.take(n).map(|_| ())
    }
    fn u8(&mut self) -> Result<u8, String> {
        Ok(self.take(1)?[0])
    }
    fn u16(&mut self) -> Result<u16, String> {
        let b = self.take(2)?;
        Ok(u16::from_le_bytes([b[0], b[1]]))
    }
    fn u32(&mut self) -> Result<u32, String> {
        let b = self.take(4)?;
        Ok(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }
    fn u64(&mut self) -> Result<u64, String> {
        let b = self.take(8)?;
        Ok(u64::from_le_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]]))
    }
    fn uint(&mut self, n: usize) -> Result<u64, String> {
        let b = self.take(n)?;
        let mut v = 0u64;
        for (i, &x) in b.iter().enumerate() {
            v |= (x as u64) << (8 * i);
        }
        Ok(v)
    }
    fn sub(&mut self, n: usize) -> Result<Reader<'a>, String> {
        let base = self.tell();
        let b = self.take(n)?;
        Ok(Reader::new(b, base))
    }
}

fn guid_from(bytes: &[u8]) -> String {
    let d1 = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
    let d2 = u16::from_le_bytes([bytes[4], bytes[5]]);
    let d3 = u16::from_le_bytes([bytes[6], bytes[7]]);
    let mut s = format!("{d1:08x}-{d2:04x}-{d3:04x}-");
    for (i, &b) in bytes[8..16].iter().enumerate() {
        if i == 2 {
            s.push('-');
        }
        s.push_str(&format!("{b:02x}"));
    }
    s
}

fn read_guid(r: &mut Reader) -> Result<String, String> {
    Ok(guid_from(r.take(16)?))
}

fn read_storage_string(r: &mut Reader) -> Result<String, String> {
    let count = r.u32()? as usize;
    if count > 4096 {
        return Err("内嵌文件名称过长，数据可能已损坏".into());
    }
    let raw = r.take(count * 2)?;
    Ok(decode_utf16(raw))
}

fn read_ext_guid(r: &mut Reader) -> Result<String, String> {
    let g = read_guid(r)?;
    let n = r.u32()?;
    Ok(format!("{g}:{n}"))
}

fn read_context_id(r: &mut Reader) -> Result<String, String> {
    let v = read_ext_guid(r)?;
    Ok(if v == ZERO_EXT { String::new() } else { v })
}

fn chunk_reference(header: u32, body: &mut Reader) -> Result<(u64, u64), String> {
    let stp_format = ((header >> 23) & 3) as usize;
    let cb_format = ((header >> 25) & 3) as usize;
    let stp = body.uint([8usize, 4, 2, 4][stp_format])?;
    let size = body.uint([4usize, 8, 1, 2][cb_format])?;
    let offset = stp * if stp_format >= 2 { 8 } else { 1 };
    let size = size * if cb_format >= 2 { 8 } else { 1 };
    Ok((offset, size))
}

fn slice_at<'a>(data: &'a [u8], offset: u64, size: u64, what: &str) -> Result<Reader<'a>, String> {
    let total = data.len() as u64;
    if offset > total || size > total || offset.checked_add(size).map(|e| e > total).unwrap_or(true) {
        return Err(format!(
            "{what} 指向了文件范围之外（偏移 0x{offset:x}，大小 {size}），文件可能已损坏"
        ));
    }
    Ok(Reader::new(&data[offset as usize..(offset + size) as usize], offset as usize))
}

fn decode_utf16(bytes: &[u8]) -> String {
    let units: Vec<u16> = bytes
        .chunks_exact(2)
        .map(|c| u16::from_le_bytes([c[0], c[1]]))
        .collect();
    let s = String::from_utf16_lossy(&units);
    s.trim_end_matches('\0').to_string()
}

/* ============================ 属性集 ============================ */

#[derive(Clone, Debug)]
enum Value {
    Null,
    Bool(bool),
    Int(i64),
    Str(String),
    Bytes(Vec<u8>),
    Ref(String),
    Refs(Vec<String>),
    Set(Vec<Property>),
    Array(Vec<Vec<Property>>),
}

#[derive(Clone, Debug)]
struct Property {
    id: u32,
    value: Value,
}

impl Property {
    fn name(&self) -> u32 {
        self.id & 0x7FFF_FFFF
    }
    fn as_str(&self) -> Option<&str> {
        match &self.value {
            Value::Str(s) => Some(s),
            _ => None,
        }
    }
    fn as_bool(&self) -> Option<bool> {
        match self.value {
            Value::Bool(b) => Some(b),
            _ => None,
        }
    }
    fn as_i64(&self) -> Option<i64> {
        match self.value {
            Value::Int(i) => Some(i),
            _ => None,
        }
    }
    fn as_bytes(&self) -> Option<&[u8]> {
        match &self.value {
            Value::Bytes(b) => Some(b),
            _ => None,
        }
    }
}

fn is_unicode_property(id: u32) -> bool {
    matches!(
        id,
        0x1C00_1C0A
            | 0x1C00_1C22
            | 0x1C00_1C52
            | 0x1C00_1CF3
            | 0x1C00_1D3C
            | 0x1C00_1D75
            | 0x1C00_1D9C
            | 0x1C00_1D9D
            | 0x1C00_1D9E
            | 0x1C00_1DD7
            | 0x1C00_1E20
            | 0x1C00_1E58
            | 0x1C00_345A
            | 0x1C00_3468
            | 0x1C00_348A
            | 0x1C00_349B
    )
}

struct PropDecoder<'a, 'b> {
    r: Reader<'a>,
    streams: [&'b [String]; 3],
    positions: [usize; 3],
    depth: usize,
}

impl<'a, 'b> PropDecoder<'a, 'b> {
    fn decode_set(&mut self) -> Result<Vec<Property>, String> {
        if self.depth >= 64 {
            return Err("属性嵌套层数超过限制，文件可能已损坏".into());
        }
        self.depth += 1;
        let res = self.decode_set_inner();
        self.depth -= 1;
        res
    }

    fn decode_set_inner(&mut self) -> Result<Vec<Property>, String> {
        let count = self.r.u16()? as usize;
        if count > 8192 {
            return Err("属性数量异常，文件可能已损坏".into());
        }
        let mut ids = Vec::with_capacity(count);
        for _ in 0..count {
            ids.push(self.r.u32()?);
        }
        let has_unicode = ids.iter().any(|id| id & 0x7FFF_FFFF == P_RICH_TEXT_UNICODE);
        let mut out = Vec::with_capacity(count);
        for id in ids {
            let value = self.read_value(id, has_unicode)?;
            out.push(Property { id, value });
        }
        Ok(out)
    }

    fn read_value(&mut self, id: u32, has_unicode: bool) -> Result<Value, String> {
        let ty = (id >> 26) & 31;
        let pid = id & 0x7FFF_FFFF;
        let mut val = match ty {
            1 => Value::Null,
            2 => Value::Bool((id >> 31) != 0),
            3..=7 => {
                if ty == 7 {
                    let n = self.r.u32()? as usize;
                    if n > self.r.remaining() {
                        return Err("属性长度超出数据范围，文件可能已损坏".into());
                    }
                    Value::Bytes(self.r.take(n)?.to_vec())
                } else {
                    let size = 1usize << (ty - 3);
                    let raw = self.r.take(size)?;
                    let mut v: i64 = 0;
                    for (i, &x) in raw.iter().enumerate() {
                        v |= (x as i64) << (8 * i);
                    }
                    Value::Int(v)
                }
            }
            8..=13 => {
                let si = ((ty - 8) / 2) as usize;
                let cnt = if ty % 2 == 1 {
                    let c = self.r.u32()? as usize;
                    if c > 1_000_000 {
                        return Err("对象引用数量异常，文件可能已损坏".into());
                    }
                    c
                } else {
                    1
                };
                let stream = self.streams[si];
                let start = self.positions[si];
                if start + cnt > stream.len() {
                    return Err("属性引用超出了引用流范围，文件可能已损坏".into());
                }
                self.positions[si] = start + cnt;
                if ty % 2 == 1 {
                    Value::Refs(stream[start..start + cnt].to_vec())
                } else {
                    Value::Ref(stream[start].clone())
                }
            }
            16 => {
                let count = self.r.u32()? as usize;
                if count == 0 {
                    Value::Array(Vec::new())
                } else {
                    let head = self.r.u32()?;
                    if ((head >> 26) & 31) != 17 {
                        return Err("属性数组格式不正确，文件可能已损坏".into());
                    }
                    if count > 100_000 || count > self.r.remaining() / 2 + 1 {
                        return Err("属性数组超出数据范围，文件可能已损坏".into());
                    }
                    let mut arr = Vec::with_capacity(count.min(512));
                    for _ in 0..count {
                        arr.push(self.decode_set()?);
                    }
                    Value::Array(arr)
                }
            }
            17 => Value::Set(self.decode_set()?),
            _ => return Err(format!("未知的属性值类型 0x{ty:02X}，文件可能已损坏")),
        };
        if let Value::Bytes(b) = &val {
            if is_unicode_property(pid) {
                val = Value::Str(decode_utf16(b));
            } else if pid == P_TEXT_EXTENDED_ASCII && !has_unicode {
                let (s, _, _) = encoding_rs::WINDOWS_1252.decode(b);
                val = Value::Str(s.trim_end_matches('\0').to_string());
            }
        }
        Ok(val)
    }
}

/* ============================ 修订存储解析 ============================ */

#[derive(Clone, Debug, Default)]
struct OneObj {
    id: String,
    jcid: u32,
    space_id: String,
    props: Vec<Property>,
}

impl OneObj {
    fn get(&self, name: u32) -> Option<&Property> {
        self.props.iter().find(|p| p.name() == name)
    }
    fn get_str(&self, name: u32) -> Option<&str> {
        self.get(name).and_then(|p| p.as_str())
    }
    fn flag(&self, name: u32) -> Option<bool> {
        self.get(name).and_then(|p| p.as_bool())
    }
    fn refs(&self, ids: &[u32]) -> Vec<String> {
        let mut out = Vec::new();
        for &nid in ids {
            for p in &self.props {
                if p.name() != nid {
                    continue;
                }
                match &p.value {
                    Value::Ref(s) => out.push(s.clone()),
                    Value::Refs(v) => out.extend(v.iter().cloned()),
                    _ => {}
                }
            }
        }
        out
    }
    fn text(&self) -> String {
        if let Some(s) = self.get_str(P_RICH_TEXT_UNICODE) {
            return s.to_string();
        }
        if let Some(s) = self.get_str(P_TEXT_EXTENDED_ASCII) {
            return s.to_string();
        }
        String::new()
    }
}

#[derive(Clone, Debug, Default)]
struct Context {
    object_space_id: String,
    revision_id: String,
    manifest_offset: usize,
    global_ids: HashMap<u32, String>,
}

#[derive(Clone, Debug, Default)]
struct RevisionInfo {
    dependent: String,
    object_space_id: String,
    root_objects: Vec<(u32, String)>,
}

fn set_root(roots: &mut Vec<(u32, String)>, role: u32, id: String) {
    if let Some(slot) = roots.iter_mut().find(|(r, _)| *r == role) {
        slot.1 = id;
    } else {
        roots.push((role, id));
    }
}

#[derive(Default)]
struct Store {
    objects: HashMap<String, OneObj>,
    object_order: Vec<String>,
    spaces: HashMap<String, Vec<String>>,
    roots: HashMap<String, Vec<String>>,
    attachments: HashMap<String, Vec<u8>>,
    /// 文件声明节点（0x072/0x073）：对象 ID → 附件 GUID
    attachment_links: HashMap<String, String>,
    current_revisions: HashMap<String, String>,
    warnings: Vec<String>,
}

struct Parser<'a> {
    data: &'a [u8],
    committed_counts: HashMap<u32, u32>,
    revisions: HashMap<String, RevisionInfo>,
    revision_order: Vec<String>,
    revision_objects: HashMap<String, HashMap<String, OneObj>>,
    rev_obj_order: HashMap<String, Vec<String>>,
    global_tables: HashMap<String, HashMap<u32, String>>,
    roles: HashMap<(String, String, u32), String>,
    seen_revisions: HashSet<(usize, String)>,
    active_lists: HashSet<u64>,
    node_budget: i64,
    unknown_nodes: HashMap<u32, u32>,
    attachments: HashMap<String, Vec<u8>>,
    attachment_links: HashMap<String, String>,
}

impl<'a> Parser<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self {
            data,
            committed_counts: HashMap::new(),
            revisions: HashMap::new(),
            revision_order: Vec::new(),
            revision_objects: HashMap::new(),
            rev_obj_order: HashMap::new(),
            global_tables: HashMap::new(),
            roles: HashMap::new(),
            seen_revisions: HashSet::new(),
            active_lists: HashSet::new(),
            node_budget: (data.len() as i64 * 4).max(4096),
            unknown_nodes: HashMap::new(),
            attachments: HashMap::new(),
            attachment_links: HashMap::new(),
        }
    }

    fn parse(mut self) -> Result<Store, String> {
        if self.data.len() < 1024 {
            return Err("文件太小，不是有效的 OneNote .one 文件".into());
        }
        let file_type = guid_from(&self.data[0..16]);
        if file_type == TOC_TYPE {
            return Err("这是 .onetoc2 目录文件，不是分区 .one；请选择具体的 .one 分区文件".into());
        }
        if file_type != ONE_TYPE {
            return Err("不是有效的 OneNote .one 文件（文件头标识不匹配）。仅支持 OneNote 2010 及以后版本保存的 .one".into());
        }
        let format = guid_from(&self.data[48..64]);
        if format == PACKAGE_FORMAT {
            return Err("这是 OneNote 包格式的 .one 文件，暂不支持直接读取；请在 OneNote 中打开后「另存为」新分区，或导出为 PDF 再导入".into());
        }
        if format != REVISION_FORMAT {
            return Err("不支持的 OneNote 文件格式（可能是早期 2003/2007 版本）；请在 OneNote 中另存为新版 .one 后再试".into());
        }
        let versions = [
            u32::from_le_bytes([self.data[64], self.data[65], self.data[66], self.data[67]]),
            u32::from_le_bytes([self.data[68], self.data[69], self.data[70], self.data[71]]),
            u32::from_le_bytes([self.data[72], self.data[73], self.data[74], self.data[75]]),
            u32::from_le_bytes([self.data[76], self.data[77], self.data[78], self.data[79]]),
        ];
        if versions.iter().any(|v| *v != 42) {
            return Err(format!(
                "不支持的 OneNote 修订格式版本（{}）；仅支持 OneNote 2010 及以后保存的 .one",
                versions[0]
            ));
        }
        let transactions = u32::from_le_bytes([self.data[96], self.data[97], self.data[98], self.data[99]]);
        let tx_off = u64::from_le_bytes(self.data[160..168].try_into().unwrap());
        let tx_size = u32::from_le_bytes(self.data[168..172].try_into().unwrap()) as u64;
        let root_off = u64::from_le_bytes(self.data[172..180].try_into().unwrap());
        let root_size = u32::from_le_bytes(self.data[180..184].try_into().unwrap()) as u64;
        let expected_length = u64::from_le_bytes(self.data[196..204].try_into().unwrap());
        if expected_length > self.data.len() as u64 {
            return Err(format!(
                "文件不完整：开头声明 {} 字节，实际只有 {} 字节（可能复制/下载未完成）",
                expected_length,
                self.data.len()
            ));
        }
        self.read_transactions((tx_off, tx_size), transactions)?;
        let mut ctx = Context::default();
        self.read_list((root_off, root_size), &mut ctx, 0)?;
        Ok(self.finish())
    }

    fn finish(mut self) -> Store {
        let mut store = Store {
            attachments: std::mem::take(&mut self.attachments),
            attachment_links: std::mem::take(&mut self.attachment_links),
            ..Default::default()
        };
        // 1) 合并修订依赖（子修订覆盖父修订）
        let order = self.revision_order.clone();
        let mut resolved: HashSet<String> = HashSet::new();
        for rev_id in &order {
            let mut chain: Vec<String> = Vec::new();
            let mut current = rev_id.clone();
            let mut seen: HashSet<String> = HashSet::new();
            while !resolved.contains(&current) {
                if !seen.insert(current.clone()) || chain.len() > 4096 {
                    break;
                }
                chain.push(current.clone());
                let Some(info) = self.revisions.get(&current) else { break };
                let dep = info.dependent.clone();
                if dep.is_empty() || dep == ZERO_EXT {
                    break;
                }
                if !self.revisions.contains_key(&dep) {
                    break;
                }
                current = dep;
            }
            for cur in chain.into_iter().rev() {
                let dep = self
                    .revisions
                    .get(&cur)
                    .map(|r| r.dependent.clone())
                    .unwrap_or_default();
                if !dep.is_empty() && self.revisions.contains_key(&dep) {
                    let parent_roots = self
                        .revisions
                        .get(&dep)
                        .map(|r| r.root_objects.clone())
                        .unwrap_or_default();
                    let parent_objs = self.revision_objects.get(&dep).cloned().unwrap_or_default();
                    let parent_order = self.rev_obj_order.get(&dep).cloned().unwrap_or_default();
                    if let Some(info) = self.revisions.get_mut(&cur) {
                        let mut roots = parent_roots;
                        for (role, id) in &info.root_objects {
                            set_root(&mut roots, *role, id.clone());
                        }
                        info.root_objects = roots;
                    }
                    let cur_objs = self.revision_objects.get(&cur).cloned().unwrap_or_default();
                    let cur_order = self.rev_obj_order.get(&cur).cloned().unwrap_or_default();
                    let mut merged = parent_objs;
                    let mut morder = parent_order;
                    for id in cur_order {
                        if let Some(o) = cur_objs.get(&id) {
                            if merged.insert(id.clone(), o.clone()).is_none() {
                                morder.push(id);
                            }
                        }
                    }
                    self.revision_objects.insert(cur.clone(), merged);
                    self.rev_obj_order.insert(cur.clone(), morder);
                }
                resolved.insert(cur);
            }
        }
        // 2) 选出每个对象空间的当前默认修订
        for rev_id in &order {
            let Some(info) = self.revisions.get(rev_id) else { continue };
            let space = &info.object_space_id;
            let is_default = self
                .roles
                .iter()
                .any(|((s, ctx, role), r)| s == space && *role == 1 && (ctx.is_empty() || ctx == ZERO_EXT) && r == rev_id);
            if is_default && self.revision_objects.contains_key(rev_id) {
                store.current_revisions.insert(space.clone(), rev_id.clone());
            }
        }
        for rev_id in &order {
            let Some(info) = self.revisions.get(rev_id) else { continue };
            if store.current_revisions.get(&info.object_space_id) != Some(rev_id) {
                continue;
            }
            if let Some(objs) = self.revision_objects.get(rev_id) {
                let ord = self.rev_obj_order.get(rev_id).cloned().unwrap_or_default();
                for id in ord {
                    if let Some(o) = objs.get(&id) {
                        if !store.objects.contains_key(&id) {
                            store.object_order.push(id.clone());
                        }
                        store.objects.insert(id, o.clone());
                    }
                }
            }
        }
        // 3) 分组对象空间 / 根对象
        for id in &store.object_order {
            if let Some(o) = store.objects.get(id) {
                if !o.space_id.is_empty() {
                    store.spaces.entry(o.space_id.clone()).or_default().push(id.clone());
                }
            }
        }
        for (space, rev_id) in &store.current_revisions {
            if let Some(info) = self.revisions.get(rev_id) {
                let list: Vec<String> = info.root_objects.iter().map(|(_, id)| id.clone()).collect();
                store.roots.insert(space.clone(), list);
            }
        }
        let mut kinds: Vec<(&u32, &u32)> = self.unknown_nodes.iter().collect();
        kinds.sort_by_key(|(k, _)| **k);
        if !kinds.is_empty() {
            let total: u32 = kinds.iter().map(|(_, v)| **v).sum();
            store.warnings.push(format!("已忽略 {total} 个未识别的 OneNote 结构节点"));
        }
        store
    }

    fn read_transactions(&mut self, mut reference: (u64, u64), count: u32) -> Result<(), String> {
        if count == 0 {
            return Err("OneNote 文件头声明的事务数为 0，文件可能已损坏".into());
        }
        let mut seen: HashSet<u64> = HashSet::new();
        let mut completed = 0u32;
        while completed < count {
            let (offset, size) = reference;
            if !seen.insert(offset) {
                return Err("OneNote 事务日志出现循环引用".into());
            }
            let data = self.data;
            let mut r = slice_at(data, offset, size, "事务日志")?;
            // 片段末尾 12 字节是下一片段引用（offset u64 + size u32），可能再补 4 字节对齐到 8 字节；
            // 没有后续片段时剩余空间可能全是 0 填充。
            while r.remaining() > 16 {
                let list_id = r.u32()?;
                let node_count = r.u32()?;
                if list_id == 1 {
                    completed += 1;
                    if completed == count {
                        return Ok(());
                    }
                } else if list_id == 0 {
                    return Err("OneNote 事务日志里有无效的列表标识，文件可能已损坏".into());
                } else {
                    self.committed_counts.insert(list_id, node_count);
                }
            }
            if r.remaining() < 12 {
                return Err("OneNote 事务日志片段缺少后续指针，文件可能已损坏".into());
            }
            let off = r.u64()?;
            let sz = r.u32()? as u64;
            if off == NIL_OFFSET || sz == 0 {
                return Err("OneNote 事务日志提前结束（已提交的事务数不足）".into());
            }
            reference = (off, sz);
        }
        Ok(())
    }

    fn read_list(&mut self, reference: (u64, u64), context: &mut Context, depth: usize) -> Result<(), String> {
        if depth > 64 {
            return Err("OneNote 文件节点列表嵌套过深，文件可能已损坏".into());
        }
        let first_offset = reference.0;
        if !self.active_lists.insert(first_offset) {
            return Err("OneNote 文件节点列表存在循环引用".into());
        }
        let res = self.read_list_inner(reference, context, depth);
        self.active_lists.remove(&first_offset);
        res
    }

    fn read_list_inner(&mut self, mut reference: (u64, u64), context: &mut Context, depth: usize) -> Result<(), String> {
        let data = self.data;
        let mut seen: HashSet<u64> = HashSet::new();
        let mut consumed: u32 = 0;
        let mut expected_list_id: Option<u32> = None;
        let mut expected_sequence: u32 = 0;
        loop {
            let (offset, size) = reference;
            if !seen.insert(offset) || size < 36 {
                return Err("OneNote 文件节点列表片段无效或成环，文件可能已损坏".into());
            }
            let mut r = slice_at(data, offset, size, "文件节点列表片段")?;
            let magic = r.u64()?;
            let list_id = r.u32()?;
            let sequence = r.u32()?;
            if magic != LIST_MAGIC || sequence != expected_sequence {
                return Err("OneNote 文件节点列表片段头不正确，文件可能已损坏".into());
            }
            if let Some(prev) = expected_list_id {
                if prev != list_id {
                    return Err("OneNote 文件节点列表标识不一致，文件可能已损坏".into());
                }
            }
            expected_list_id = Some(list_id);
            expected_sequence += 1;
            let Some(&limit) = self.committed_counts.get(&list_id) else {
                return Err("OneNote 节点列表没有对应的事务提交记录，文件可能已损坏".into());
            };
            // 片段尾部 20 字节：下一片段引用 (12) + 固定页脚 (8)
            let mut trailer = slice_at(data, offset + size - 20, 20, "节点列表片段尾部")?;
            let next_off = trailer.u64()?;
            let next_size = trailer.u32()? as u64;
            let footer = trailer.u64()?;
            if footer != LIST_FOOTER {
                return Err("OneNote 文件节点列表片段页脚不正确，文件可能已损坏".into());
            }
            let body_limit = size as usize - 20;
            while consumed < limit && r.pos + 4 <= body_limit {
                self.node_budget -= 1;
                if self.node_budget < 0 {
                    return Err("OneNote 文件结构过于复杂，已停止解析".into());
                }
                let header = r.u32()?;
                let node_id = header & 1023;
                let node_size = (header >> 10) & 8191;
                if node_id == 255 {
                    consumed += 1;
                    break;
                }
                if node_size < 4 || r.pos + (node_size as usize - 4) > body_limit {
                    return Err("OneNote 文件节点长度无效，文件可能已损坏".into());
                }
                let mut body = r.sub(node_size as usize - 4)?;
                consumed += 1;
                self.read_node(node_id, header, &mut body, context, depth)?;
            }
            if consumed >= limit {
                return Ok(());
            }
            if next_off == NIL_OFFSET {
                return Err("OneNote 文件节点列表在提交数量之前提前结束，文件可能已损坏".into());
            }
            reference = (next_off, next_size);
        }
    }

    fn compact_id(&self, r: &mut Reader, context: &Context) -> Result<String, String> {
        let value = r.u32()?;
        let index = value >> 8;
        let guid = context
            .global_ids
            .get(&index)
            .ok_or_else(|| format!("OneNote 紧凑标识未定义（索引 {index}），文件可能已损坏"))?;
        Ok(format!("{guid}:{}", value & 255))
    }

    fn read_id_stream(&self, r: &mut Reader, context: &Context) -> Result<(u32, Vec<String>), String> {
        let header = r.u32()?;
        let count = (header & 0x00FF_FFFF) as usize;
        if count > r.remaining() / 4 {
            return Err("OneNote 对象标识流超出数据范围，文件可能已损坏".into());
        }
        let mut ids = Vec::with_capacity(count.min(4096));
        for _ in 0..count {
            ids.push(self.compact_id(r, context)?);
        }
        Ok((header, ids))
    }

    fn read_node(&mut self, node_id: u32, header: u32, body: &mut Reader<'a>, context: &mut Context, depth: usize) -> Result<(), String> {
        let base_type = (header >> 27) & 15;
        let reference = if base_type == 1 || base_type == 2 {
            Some(chunk_reference(header, body)?)
        } else {
            None
        };
        match node_id {
            0x004 => {
                let _ = read_ext_guid(body)?;
            }
            0x00C | 0x014 => {
                let start = body.tell();
                let space = read_ext_guid(body)?;
                if node_id == 0x014 {
                    context.manifest_offset = start;
                    self.roles.retain(|k, _| k.0 != space);
                }
                context.object_space_id = space;
            }
            0x008 | 0x010 | 0x090 | 0x0B0 => {
                let mut child = context.clone();
                if node_id == 0x008 {
                    child.object_space_id = read_ext_guid(body)?;
                } else if node_id == 0x0B0 {
                    let _group = read_ext_guid(body)?;
                }
                let r = reference.ok_or_else(|| "OneNote 文件节点缺少子列表引用".to_string())?;
                self.read_list(r, &mut child, depth + 1)?;
            }
            0x01B | 0x01E | 0x01F => {
                self.start_revision(node_id, body, context)?;
            }
            0x01C => {
                self.global_tables.insert(context.revision_id.clone(), context.global_ids.clone());
            }
            0x021 | 0x022 => {
                context.global_ids.clear();
            }
            0x024 => {
                let index = body.u32()?;
                let guid = read_guid(body)?;
                context.global_ids.insert(index, guid);
            }
            0x025 | 0x026 => {
                self.map_global_ids(node_id, body, context)?;
            }
            0x059 | 0x05A => {
                let object_id = if node_id == 0x059 { self.compact_id(body, context)? } else { read_ext_guid(body)? };
                let role = body.u32()?;
                if let Some(rev) = self.revisions.get_mut(&context.revision_id) {
                    set_root(&mut rev.root_objects, role, object_id);
                }
            }
            0x05C | 0x05D => {
                let revision_id = read_ext_guid(body)?;
                let role_id = body.u32()?;
                let context_id = if node_id == 0x05D { read_context_id(body)? } else { String::new() };
                self.roles.insert((context.object_space_id.clone(), context_id, role_id), revision_id);
            }
            0x0B4 => {
                let _group = read_ext_guid(body)?;
            }
            0x0A4 | 0x0A5 | 0x0C4 | 0x0C5 => {
                self.read_object(node_id, body, context, reference)?;
            }
            0x072 | 0x073 => {
                // 内嵌文件声明：对象 ID + JCID + UTF-16 引用串（<ifndf>{ATTACHMENT-GUID}）+ 扩展名
                // 图片/附件的属性引用的是这里的对象 ID，再通过引用串映射到 0x094 的附件数据块
                let object_id = self.compact_id(body, context)?;
                let _jcid = body.u32()?;
                body.skip(if node_id == 0x072 { 1 } else { 4 })?;
                let reference = read_storage_string(body)?;
                let _extension = read_storage_string(body).unwrap_or_default();
                let attachment_id = reference
                    .trim_start_matches("<ifndf>")
                    .trim_matches(|c| c == '{' || c == '}' || c == ' ')
                    .to_ascii_lowercase();
                if !attachment_id.is_empty() {
                    self.attachment_links.insert(object_id, attachment_id);
                }
            }
            0x094 => {
                self.read_attachment(body, reference)?;
            }
            0x07C => {
                return Err("这个 .one 分区设置了密码（已加密），暂不支持导入；请先在 OneNote 中取消分区密码后再试".into());
            }
            0x028 | 0x084 | 0x08C | 0x0B8 | 0x0C2 => {}
            other => {
                *self.unknown_nodes.entry(other).or_insert(0) += 1;
            }
        }
        Ok(())
    }

    fn start_revision(&mut self, node_id: u32, body: &mut Reader, context: &mut Context) -> Result<(), String> {
        let revision_id = read_ext_guid(body)?;
        context.revision_id = revision_id.clone();
        let identity = (context.manifest_offset, revision_id.clone());
        if !self.seen_revisions.insert(identity) {
            return Err("OneNote 修订清单里出现了重复的修订标识，文件可能已损坏".into());
        }
        let dependency = read_ext_guid(body)?;
        if node_id == 0x01B {
            body.skip(8)?;
        }
        let _role_id = body.u32()?;
        let encryption = body.u16()?;
        if encryption != 0 {
            return Err("这个 .one 分区设置了密码（已加密），暂不支持导入；请先在 OneNote 中取消分区密码后再试".into());
        }
        let context_id = if node_id == 0x01F { read_context_id(body)? } else { String::new() };
        self.revisions.insert(
            revision_id.clone(),
            RevisionInfo {
                dependent: dependency,
                object_space_id: context.object_space_id.clone(),
                root_objects: Vec::new(),
            },
        );
        self.revision_order.push(revision_id.clone());
        self.revision_objects.entry(revision_id.clone()).or_default();
        self.rev_obj_order.entry(revision_id.clone()).or_default();
        self.roles.insert(
            (context.object_space_id.clone(), context_id, _role_id),
            revision_id,
        );
        context.global_ids.clear();
        Ok(())
    }

    fn map_global_ids(&mut self, node_id: u32, body: &mut Reader, context: &mut Context) -> Result<(), String> {
        let dep = self
            .revisions
            .get(&context.revision_id)
            .map(|r| r.dependent.clone())
            .unwrap_or_default();
        let previous = self.global_tables.get(&dep).cloned().unwrap_or_default();
        let (source, count, target) = if node_id == 0x025 {
            let s = body.u32()?;
            let t = body.u32()?;
            (s, 1u32, t)
        } else {
            let s = body.u32()?;
            let c = body.u32()?;
            let t = body.u32()?;
            (s, c, t)
        };
        if count as usize > previous.len() {
            return Err("OneNote 全局标识映射超出范围，文件可能已损坏".into());
        }
        for delta in 0..count {
            let src = source.wrapping_add(delta);
            let Some(guid) = previous.get(&src) else {
                return Err("OneNote 全局标识映射缺少来源项，文件可能已损坏".into());
            };
            context.global_ids.insert(target.wrapping_add(delta), guid.clone());
        }
        Ok(())
    }

    fn read_object(&mut self, node_id: u32, body: &mut Reader, context: &mut Context, reference: Option<(u64, u64)>) -> Result<(), String> {
        let object_id = self.compact_id(body, context)?;
        let jcid = body.u32()?;
        body.skip(1)?;
        if node_id == 0x0A5 || node_id == 0x0C5 {
            body.skip(4)?;
        } else {
            body.skip(1)?;
        }
        if node_id == 0x0C4 || node_id == 0x0C5 {
            body.skip(16)?;
        }
        let (off, size) = reference.ok_or_else(|| "OneNote 对象缺少属性数据块".to_string())?;
        let data = self.data;
        let mut reader = slice_at(data, off, size, "对象属性集")?;
        let mut props = Vec::new();
        if jcid & 0x0002_0000 != 0 {
            let (flags, object_ids) = self.read_id_stream(&mut reader, context)?;
            let mut space_ids = Vec::new();
            let mut context_ids = Vec::new();
            if flags & 0x8000_0000 == 0 {
                let (sflags, sids) = self.read_id_stream(&mut reader, context)?;
                space_ids = sids;
                if sflags & 0x4000_0000 != 0 {
                    let (_cflags, cids) = self.read_id_stream(&mut reader, context)?;
                    context_ids = cids;
                }
            }
            let mut dec = PropDecoder {
                r: reader,
                streams: [&object_ids[..], &space_ids[..], &context_ids[..]],
                positions: [0; 3],
                depth: 0,
            };
            props = dec.decode_set()?;
        }
        let obj = OneObj {
            id: object_id.clone(),
            jcid,
            space_id: context.object_space_id.clone(),
            props,
        };
        let rev = context.revision_id.clone();
        if !self.revisions.contains_key(&rev) {
            return Err("OneNote 对象出现在修订清单之外，文件可能已损坏".into());
        }
        let map = self.revision_objects.entry(rev.clone()).or_default();
        let order = self.rev_obj_order.entry(rev).or_default();
        let is_new = !map.contains_key(&object_id);
        map.insert(object_id.clone(), obj);
        if is_new {
            order.push(object_id);
        }
        Ok(())
    }

    fn read_attachment(&mut self, body: &mut Reader, reference: Option<(u64, u64)>) -> Result<(), String> {
        let att_id = read_guid(body)?;
        let Some((off, size)) = reference else {
            return Ok(());
        };
        let data = self.data;
        if off.checked_add(size).map(|e| e > data.len() as u64).unwrap_or(true) || size < 32 {
            return Ok(());
        }
        let mut r = slice_at(data, off, size, "内嵌附件")?;
        let hdr = read_guid(&mut r)?;
        if hdr != "bde316e7-2665-4511-a4c4-8d4d0b7a9eac" {
            return Ok(());
        }
        let length = r.u64()?;
        if r.skip(12).is_err() {
            return Ok(());
        }
        if length > r.remaining() as u64 {
            return Ok(());
        }
        let payload = r.take(length as usize)?.to_vec();
        self.attachments.insert(att_id, payload);
        Ok(())
    }
}

/* ============================ 内容模型装配 ============================ */

#[derive(Clone, Debug, Default)]
struct BlockStyle {
    bold: bool,
    italic: bool,
    underline: bool,
    strike: bool,
    sup: bool,
    sub: bool,
    href: Option<String>,
    ordered: bool,
    level: u32,
}

#[derive(Clone, Debug, Default)]
struct RunStyle {
    bold: bool,
    italic: bool,
    underline: bool,
    strike: bool,
    sup: bool,
    sub: bool,
    href: Option<String>,
}

#[derive(Clone, Debug)]
struct Run {
    text: String,
    style: RunStyle,
}

#[derive(Clone, Debug, Default)]
struct Block {
    kind: String,
    text: String,
    runs: Vec<Run>,
    children: Vec<Block>,
    style: BlockStyle,
    is_title_meta: bool,
    attachment: Option<Vec<u8>>,
    attach_name: String,
    attach_mime: Option<&'static str>,
}

/// 单元格纯文字（含所有嵌套子块的文字；用于扁平 rows 兜底）
fn cell_text(block: &Block) -> String {
    let mut parts: Vec<String> = Vec::new();
    let own = clean_text(&block.text);
    if !own.is_empty() {
        parts.push(own);
    }
    for c in &block.children {
        let t = cell_text(c);
        if !t.is_empty() {
            parts.push(t);
        }
    }
    parts.join("\n")
}

/// 单元格自己的文字（跳过表格子块，嵌套表格的文字由 table_json 放进 {text, table}）
fn cell_own_text(block: &Block) -> String {
    let mut parts: Vec<String> = Vec::new();
    if block.kind != "table" {
        let own = clean_text(&block.text);
        if !own.is_empty() {
            parts.push(own);
        }
    }
    for c in &block.children {
        if c.kind == "table" {
            continue;
        }
        let t = cell_own_text(c);
        if !t.is_empty() {
            parts.push(t);
        }
    }
    parts.join("\n")
}

/// 单元格里嵌套的表格（直接子块优先，其次递归查找容器里的表格）
fn cell_nested_table(block: &Block) -> Option<&Block> {
    if let Some(t) = block.children.iter().find(|c| c.kind == "table") {
        return Some(t);
    }
    for c in &block.children {
        if let Some(t) = cell_nested_table(c) {
            return Some(t);
        }
    }
    None
}

fn table_row_blocks(block: &Block) -> Vec<&Block> {
    if block.children.iter().any(|c| c.kind == "row") {
        block.children.iter().filter(|c| c.kind == "row").collect()
    } else {
        block.children.iter().collect()
    }
}

fn table_row_cells(rb: &Block) -> Vec<&Block> {
    if rb.children.iter().any(|c| c.kind == "cell") {
        rb.children.iter().filter(|c| c.kind == "cell").collect()
    } else {
        rb.children.iter().collect()
    }
}

/// 表格（含任一单元格里的嵌套表格）是否需要结构化输出
fn table_has_nested(block: &Block) -> bool {
    for rb in table_row_blocks(block) {
        for cell in table_row_cells(rb) {
            if cell_nested_table(cell).is_some() {
                return true;
            }
        }
    }
    false
}

/// 把 OneNote 表格转成在线表格（grid）可用的结构化 JSON：
/// `{ rows, cols, headerRow, widths, heights, pad }`，单元格为字符串或 `{ text, table }`；最多 3 层。
fn table_json(block: &Block, depth: usize) -> Option<serde_json::Value> {
    let mut rows: Vec<Vec<serde_json::Value>> = Vec::new();
    let mut cols = 0usize;
    for rb in table_row_blocks(block) {
        if rows.len() >= MAX_TABLE_ROWS {
            break;
        }
        let mut row: Vec<serde_json::Value> = Vec::new();
        for cell in table_row_cells(rb) {
            if row.len() >= MAX_TABLE_COLS {
                break;
            }
            let mut text = cell_own_text(cell).trim().to_string();
            let sub_block = cell_nested_table(cell);
            let nested = if depth < 2 { sub_block.and_then(|t| table_json(t, depth + 1)) } else { None };
            if let Some(sub) = nested {
                if text.chars().count() > 2000 {
                    text = text.chars().take(2000).collect();
                }
                row.push(serde_json::json!({ "text": text, "table": sub }));
            } else {
                // 已到 3 层上限：再深的嵌套表摊成文字留在格子里，不丢内容
                if let Some(t) = sub_block {
                    let extra = cell_text(t).trim().to_string();
                    if !extra.is_empty() {
                        text = if text.is_empty() { extra } else { format!("{text}\n{extra}") };
                    }
                }
                if text.chars().count() > 2000 {
                    text = text.chars().take(2000).collect();
                }
                row.push(serde_json::Value::String(text));
            }
        }
        if !row.is_empty() {
            cols = cols.max(row.len());
            rows.push(row);
        }
    }
    if rows.is_empty() {
        return None;
    }
    Some(serde_json::json!({
        "rows": rows,
        "cols": cols,
        "headerRow": false,
        "widths": [],
        "heights": [],
        "pad": if depth == 0 { "m" } else { "s" }
    }))
}

fn normalize_jcid(jcid: u32) -> u32 {
    jcid & 0x001B_FFFF
}

fn block_kind(n: u32) -> &'static str {
    match n {
        J_OUTLINE | J_OUTLINE_ELEMENT | J_OUTLINE_GROUP => "container",
        J_RICH_TEXT => "paragraph",
        J_IMAGE => "image",
        J_TABLE => "table",
        J_TABLE_ROW => "row",
        J_TABLE_CELL => "cell",
        J_TITLE => "heading",
        J_EMBEDDED_FILE => "attachment",
        _ => "other",
    }
}

fn obj_style(obj: &OneObj) -> BlockStyle {
    BlockStyle {
        bold: obj.flag(P_BOLD).unwrap_or(false),
        italic: obj.flag(P_ITALIC).unwrap_or(false),
        underline: obj.flag(P_UNDERLINE).unwrap_or(false),
        strike: obj.flag(P_STRIKETHROUGH).unwrap_or(false),
        sup: obj.flag(P_SUPERSCRIPT).unwrap_or(false),
        sub: obj.flag(P_SUBSCRIPT).unwrap_or(false),
        href: obj.get_str(P_WZ_HYPERLINK_URL).map(|s| s.to_string()).filter(|s| !s.trim().is_empty()),
        ..Default::default()
    }
}

fn overlay_style(own: BlockStyle, base: BlockStyle) -> BlockStyle {
    BlockStyle {
        bold: own.bold || base.bold,
        italic: own.italic || base.italic,
        underline: own.underline || base.underline,
        strike: own.strike || base.strike,
        sup: own.sup || base.sup,
        sub: own.sub || base.sub,
        href: own.href.or(base.href),
        ordered: own.ordered || base.ordered,
        level: if own.level > 0 { own.level } else { base.level },
    }
}

fn esc_html(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 8);
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            _ => out.push(c),
        }
    }
    out
}

fn safe_href(raw: &str) -> Option<String> {
    let t = raw.trim();
    let lower = t.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("mailto:") {
        Some(t.to_string())
    } else {
        None
    }
}

fn clean_text(raw: &str) -> String {
    let s = raw.replace("\r\n", "\n").replace('\r', "\n");
    let s = s.replace('\u{feff}', "").replace('\u{fffc}', "");
    s.trim_matches(|c: char| c == '\n' || c == '\t' || c == ' ' || c == '\0').to_string()
}

fn render_html(runs: &[Run], fallback_text: &str, style: &BlockStyle) -> String {
    let build = |text: &str, st: &RunStyle| -> String {
        if text.is_empty() {
            return String::new();
        }
        let mut t = esc_html(text).replace('\n', "<br>");
        if st.sub {
            t = format!("<sub>{t}</sub>");
        } else if st.sup {
            t = format!("<sup>{t}</sup>");
        }
        if st.strike {
            t = format!("<s>{t}</s>");
        }
        if st.underline {
            t = format!("<u>{t}</u>");
        }
        if st.italic {
            t = format!("<i>{t}</i>");
        }
        if st.bold {
            t = format!("<b>{t}</b>");
        }
        if let Some(href) = st.href.as_deref().and_then(safe_href) {
            t = format!("<a href=\"{}\" target=\"_blank\" rel=\"noopener noreferrer\">{t}</a>", esc_html(&href));
        }
        t
    };
    if runs.is_empty() {
        let st = RunStyle {
            bold: style.bold,
            italic: style.italic,
            underline: style.underline,
            strike: style.strike,
            sup: style.sup,
            sub: style.sub,
            href: style.href.clone(),
        };
        build(fallback_text, &st)
    } else {
        runs.iter().map(|r| build(&r.text, &r.style)).collect::<String>()
    }
}

struct Assembler<'a> {
    store: &'a Store,
}

struct FlatCtx {
    truncated: bool,
    images: usize,
}

impl<'a> Assembler<'a> {
    fn object(&self, id: &str) -> Option<&'a OneObj> {
        self.store.objects.get(id)
    }

    fn pages(&self, id: &str, ancestry: &mut Vec<String>) -> Vec<String> {
        if ancestry.iter().any(|x| x == id) || ancestry.len() > 128 {
            return Vec::new();
        }
        let mut out = Vec::new();
        if !self.store.objects.contains_key(id) {
            ancestry.push(id.to_string());
            if let Some(roots) = self.store.roots.get(id) {
                for r in roots {
                    out.extend(self.pages(r, ancestry));
                }
            } else if let Some(ids) = self.store.spaces.get(id) {
                let list: Vec<String> = ids
                    .iter()
                    .filter(|i| {
                        self.store
                            .objects
                            .get(*i)
                            .map(|o| matches!(normalize_jcid(o.jcid), J_PAGE | 0x0002_0037))
                            .unwrap_or(false)
                    })
                    .cloned()
                    .collect();
                for i in list {
                    out.extend(self.pages(&i, ancestry));
                }
            }
            ancestry.pop();
            return out;
        }
        ancestry.push(id.to_string());
        if let Some(obj) = self.object(id) {
            if normalize_jcid(obj.jcid) == J_PAGE {
                out.push(id.to_string());
            } else {
                for child in obj.refs(&PAGE_TRAVERSE_IDS) {
                    out.extend(self.pages(&child, ancestry));
                }
            }
        }
        ancestry.pop();
        out
    }

    fn find_attachment(&self, ident: &str) -> Option<(&'a str, &'a [u8])> {
        let mapped = self.store.attachment_links.get(ident).map(|s| s.as_str()).unwrap_or(ident);
        for key in [ident, mapped, ident.split(':').next().unwrap_or(ident), mapped.split(':').next().unwrap_or(mapped)] {
            if let Some((k, v)) = self.store.attachments.get_key_value(key) {
                return Some((k.as_str(), v.as_slice()));
            }
        }
        for (k, v) in &self.store.attachments {
            if ident.contains(k.as_str()) || mapped.contains(k.as_str()) {
                return Some((k.as_str(), v.as_slice()));
            }
        }
        None
    }

    fn attachment_for(&self, obj: &OneObj, is_file: bool) -> Option<(Vec<u8>, String, Option<&'static str>)> {
        let ids = if is_file {
            obj.refs(&[P_EMBEDDED_FILE_CONTAINER])
        } else {
            obj.refs(&[P_PICTURE_CONTAINER, P_WEB_PICTURE_CONTAINER])
        };
        for ident in ids {
            if let Some((_key, bytes)) = self.find_attachment(&ident) {
                let name = if is_file {
                    obj.get_str(0x1C00_1D9C)
                        .map(|s| s.to_string())
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or_else(|| "附件".into())
                } else {
                    obj.get_str(P_IMAGE_ALT_TEXT)
                        .map(|s| s.to_string())
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or_else(|| "图片".into())
                };
                let mime = if is_file { None } else { image_kind(bytes).map(|(_, m)| m) };
                return Some((bytes.to_vec(), name, mime));
            }
        }
        None
    }

    fn runs(&self, obj: &OneObj, text: &str) -> Vec<Run> {
        let formats = obj.refs(&[P_TEXT_RUN_FORMATTING]);
        if formats.is_empty() {
            return Vec::new();
        }
        let Some(raw_indices) = obj.get(P_TEXT_RUN_INDEX).and_then(|p| p.as_bytes()) else {
            return Vec::new();
        };
        if raw_indices.len() % 4 != 0 {
            return Vec::new();
        }
        let indices: Vec<usize> = raw_indices
            .chunks_exact(4)
            .map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]]) as usize)
            .collect();
        let units: Vec<u16> = text.encode_utf16().collect();
        let mut ends = indices.clone();
        ends.push(units.len());
        if formats.len() != ends.len() {
            return Vec::new();
        }
        let mut prev = 0usize;
        for &e in &ends {
            if e < prev || e > units.len() {
                return Vec::new();
            }
            prev = e;
        }
        let mut out = Vec::with_capacity(formats.len());
        let mut start = 0usize;
        for (fmt_id, &end) in formats.iter().zip(ends.iter()) {
            let st = match self.object(fmt_id) {
                Some(so) => RunStyle {
                    bold: so.flag(P_BOLD).unwrap_or(false),
                    italic: so.flag(P_ITALIC).unwrap_or(false),
                    underline: so.flag(P_UNDERLINE).unwrap_or(false),
                    strike: so.flag(P_STRIKETHROUGH).unwrap_or(false),
                    sup: so.flag(P_SUPERSCRIPT).unwrap_or(false),
                    sub: so.flag(P_SUBSCRIPT).unwrap_or(false),
                    href: so.get_str(P_WZ_HYPERLINK_URL).map(|s| s.to_string()).filter(|s| !s.trim().is_empty()),
                },
                None => RunStyle::default(),
            };
            let run_text = String::from_utf16_lossy(&units[start..end]);
            out.push(Run { text: run_text, style: st });
            start = end;
        }
        out
    }

    fn block(&self, id: &str, ancestry: &mut Vec<String>) -> Option<Block> {
        if ancestry.iter().any(|x| x == id) || ancestry.len() > 128 {
            return None;
        }
        let obj = self.object(id)?;
        let norm = normalize_jcid(obj.jcid);
        let kind = block_kind(norm).to_string();
        let mut style = obj_style(obj);
        if let Some(ps_id) = obj.refs(&[P_PARAGRAPH_STYLE]).first() {
            if let Some(ps) = self.object(ps_id) {
                style = overlay_style(style, obj_style(ps));
            }
        }
        let is_title_meta = obj.flag(P_IS_TITLE_DATE).unwrap_or(false) || obj.flag(P_IS_TITLE_TIME).unwrap_or(false);
        ancestry.push(id.to_string());
        let children: Vec<Block> = obj
            .refs(&CHILD_IDS)
            .iter()
            .filter_map(|c| self.block(c, ancestry))
            .collect();
        ancestry.pop();

        let text = obj.text();
        let runs = if kind == "paragraph" { self.runs(obj, &text) } else { Vec::new() };
        let mut block = Block {
            kind,
            text,
            runs,
            children,
            style,
            is_title_meta,
            ..Default::default()
        };
        if norm == J_IMAGE || norm == J_EMBEDDED_FILE {
            if let Some((bytes, name, mime)) = self.attachment_for(obj, norm == J_EMBEDDED_FILE) {
                block.attachment = Some(bytes);
                block.attach_name = name;
                block.attach_mime = mime;
            }
        }
        Some(self.wrap_list(obj, block))
    }

    fn wrap_list(&self, obj: &OneObj, block: Block) -> Block {
        let lists = obj.refs(&[P_LIST_NODES]);
        if lists.is_empty() {
            return block;
        }
        let Some(list_id) = lists.last() else { return block };
        let Some(list_obj) = self.object(list_id) else { return block };
        let number_format = match list_obj.get(P_NUMBER_LIST_FORMAT).map(|p| &p.value) {
            Some(Value::Bytes(b)) if b.len() >= 2 && b.len() % 2 == 0 => decode_utf16(&b[2..]),
            _ => return block,
        };
        let ordered = number_format.contains('\u{FFFD}');
        let level = (lists.len() - 1) as u32;
        let mut item = block;
        item.kind = "list_item".into();
        Block {
            kind: "list".into(),
            style: BlockStyle {
                ordered,
                level,
                ..Default::default()
            },
            children: vec![item],
            ..Default::default()
        }
    }

    fn block_text(&self, block: &Block) -> String {
        if block.is_title_meta {
            return String::new();
        }
        let mut parts: Vec<String> = Vec::new();
        let own = block.text.trim();
        if !own.is_empty() {
            parts.push(own.to_string());
        }
        for c in &block.children {
            let t = self.block_text(c);
            if !t.trim().is_empty() {
                parts.push(t);
            }
        }
        parts.join(" ")
    }

    fn flatten(&self, block: &Block, out: &mut Vec<OneBlock>, ctx: &mut FlatCtx, list: Option<(bool, u32)>) {
        if out.len() >= MAX_BLOCKS_PER_PAGE {
            ctx.truncated = true;
            return;
        }
        match block.kind.as_str() {
            "list" => {
                let li = (block.style.ordered, block.style.level);
                for c in &block.children {
                    self.flatten(c, out, ctx, Some(li));
                }
                return;
            }
            "list_item" => {
                let (ordered, level) = list.unwrap_or((block.style.ordered, block.style.level));
                let text = clean_text(&block.text);
                if !text.is_empty() || !block.runs.is_empty() {
                    let html = render_html(&block.runs, &text, &block.style);
                    out.push(OneBlock {
                        kind: "list_item".into(),
                        text,
                        html: Some(html),
                        ordered: Some(ordered),
                        level: Some(level),
                        ..Default::default()
                    });
                }
                for c in &block.children {
                    self.flatten(c, out, ctx, None);
                }
                return;
            }
            "table" => {
                if let Some(rows) = self.table_rows(block) {
                    let rich = if table_has_nested(block) { table_json(block, 0) } else { None };
                    out.push(OneBlock {
                        kind: "table".into(),
                        rows: Some(rows),
                        rich_rows: rich,
                        ..Default::default()
                    });
                }
                // 单元格里的图片不放进表格文字，单独作为图片块接在表格后面
                for child in &block.children {
                    self.collect_images(child, out, ctx);
                }
                return;
            }
            "image" => {
                self.emit_image(block, out, ctx);
                for c in &block.children {
                    self.flatten(c, out, ctx, None);
                }
                return;
            }
            "attachment" => {
                if block.attachment.is_some() {
                    out.push(OneBlock {
                        kind: "note".into(),
                        text: format!("[OneNote 附件] {}", block.attach_name),
                        ..Default::default()
                    });
                }
                for c in &block.children {
                    self.flatten(c, out, ctx, None);
                }
                return;
            }
            "heading" => {
                let text = clean_text(&block.text);
                if !text.is_empty() || !block.runs.is_empty() {
                    let html = render_html(&block.runs, &text, &block.style);
                    out.push(OneBlock {
                        kind: "heading".into(),
                        text,
                        html: Some(html),
                        ..Default::default()
                    });
                }
                for c in &block.children {
                    self.flatten(c, out, ctx, None);
                }
                return;
            }
            _ => {
                // paragraph / container / row / cell / other
                let text = clean_text(&block.text);
                if !text.is_empty() || !block.runs.is_empty() {
                    let html = render_html(&block.runs, &text, &block.style);
                    out.push(OneBlock {
                        kind: "paragraph".into(),
                        text,
                        html: Some(html),
                        ..Default::default()
                    });
                }
                for c in &block.children {
                    self.flatten(c, out, ctx, None);
                }
            }
        }
    }

    fn emit_image(&self, block: &Block, out: &mut Vec<OneBlock>, ctx: &mut FlatCtx) {
        if out.len() >= MAX_BLOCKS_PER_PAGE {
            ctx.truncated = true;
            return;
        }
        if let Some(bytes) = &block.attachment {
            if image_kind(bytes).is_some() {
                ctx.images += 1;
                out.push(OneBlock {
                    kind: "image".into(),
                    alt: Some(block.attach_name.clone()),
                    mime: block.attach_mime.map(|s| s.to_string()),
                    raw_image: Some(bytes.clone()),
                    ..Default::default()
                });
            }
        }
    }

    fn collect_images(&self, block: &Block, out: &mut Vec<OneBlock>, ctx: &mut FlatCtx) {
        if block.kind == "image" {
            self.emit_image(block, out, ctx);
        }
        for c in &block.children {
            self.collect_images(c, out, ctx);
        }
    }

    fn table_rows(&self, block: &Block) -> Option<Vec<Vec<String>>> {
        table_rows_flat(block)
    }
}

/// 扁平表格行（单元格文字含子表文字；不依赖 Reader/Store，便于单测）
fn table_rows_flat(block: &Block) -> Option<Vec<Vec<String>>> {
        let row_blocks: Vec<&Block> = if block.children.iter().any(|c| c.kind == "row") {
            block.children.iter().filter(|c| c.kind == "row").collect()
        } else {
            block.children.iter().collect()
        };
        let mut rows: Vec<Vec<String>> = Vec::new();
        for rb in row_blocks {
            if rows.len() >= MAX_TABLE_ROWS {
                break;
            }
            let cells: Vec<&Block> = if rb.children.iter().any(|c| c.kind == "cell") {
                rb.children.iter().filter(|c| c.kind == "cell").collect()
            } else {
                rb.children.iter().collect()
            };
            let mut row: Vec<String> = Vec::new();
            for cell in cells {
                if row.len() >= MAX_TABLE_COLS {
                    break;
                }
                let mut text = cell_text(cell);
                text = text.trim().to_string();
                if text.chars().count() > 2000 {
                    text = text.chars().take(2000).collect();
                }
                row.push(text);
            }
            if !row.is_empty() {
                rows.push(row);
            }
        }
        if rows.is_empty() {
            return None;
        }
        let cols = rows.iter().map(|r| r.len()).max().unwrap_or(0);
        for r in rows.iter_mut() {
            if r.len() < cols {
                r.resize(cols, String::new());
            }
        }
        Some(rows)
}

impl<'a> Assembler<'a> {
    fn page(&self, obj: &OneObj) -> OnePage {
        let mut raw_blocks: Vec<Block> = Vec::new();
        let mut ancestry: Vec<String> = vec![obj.id.clone()];
        for child in obj.refs(&CHILD_IDS) {
            if let Some(b) = self.block(&child, &mut ancestry) {
                raw_blocks.push(b);
            }
        }
        let title_idx = raw_blocks.iter().position(|b| b.kind == "heading");
        let cached = obj
            .get_str(P_CACHED_TITLE)
            .filter(|s| !s.trim().is_empty())
            .or_else(|| obj.get_str(P_CACHED_TITLE_FROM_PAGE).filter(|s| !s.trim().is_empty()))
            .map(|s| s.trim().to_string());
        let title = cached
            .filter(|s| !s.is_empty())
            .or_else(|| title_idx.map(|i| self.block_text(&raw_blocks[i]).trim().to_string()))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "无标题页面".to_string());
        let mut ctx = FlatCtx { truncated: false, images: 0 };
        let mut out: Vec<OneBlock> = Vec::new();
        for (i, b) in raw_blocks.iter().enumerate() {
            if Some(i) == title_idx {
                continue;
            }
            self.flatten(b, &mut out, &mut ctx, None);
        }
        // 去掉首尾连续空段落
        OnePage {
            title,
            blocks: out,
            images: ctx.images,
        }
    }
}

/// 解析 `.one` 文件内容。`file_name` 仅用于在文件缺少分区名时兜底标题。
pub fn parse(data: &[u8], file_name: &str) -> Result<OneDoc, String> {
    if data.len() > MAX_FILE_BYTES {
        return Err(format!("文件太大（{} MB），超过 {} MB 上限", data.len() / 1024 / 1024, MAX_FILE_BYTES / 1024 / 1024));
    }
    let parser = Parser::new(data);
    let mut store = parser.parse()?;
    let asm = Assembler { store: &store };
    let stem = {
        let name = file_name.rsplit(['/', '\\']).next().unwrap_or(file_name);
        let s = name.trim_end_matches(".one").trim_end_matches(".ONE").trim();
        if s.is_empty() { "OneNote 导入".to_string() } else { s.to_string() }
    };
    let mut doc_title = stem;
    let mut pages: Vec<OnePage> = Vec::new();
    let mut seen_pages: HashSet<String> = HashSet::new();
    let section_ids: Vec<String> = store
        .object_order
        .iter()
        .filter(|id| store.objects.get(*id).map(|o| normalize_jcid(o.jcid) == J_SECTION).unwrap_or(false))
        .cloned()
        .collect();
    if let Some(first_sec) = section_ids.first().and_then(|id| store.objects.get(id)) {
        if let Some(name) = first_sec.get_str(P_SECTION_DISPLAY_NAME) {
            if !name.trim().is_empty() {
                doc_title = name.trim().to_string();
            }
        }
    }
    for sec_id in &section_ids {
        let mut ancestry = Vec::new();
        let page_ids = asm.pages(sec_id, &mut ancestry);
        for pid in page_ids {
            if seen_pages.insert(pid.clone()) {
                if let Some(obj) = store.objects.get(&pid) {
                    pages.push(asm.page(obj));
                }
            }
        }
    }
    if pages.is_empty() {
        for id in &store.object_order {
            if let Some(obj) = store.objects.get(id) {
                if normalize_jcid(obj.jcid) == J_PAGE && seen_pages.insert(id.clone()) {
                    pages.push(asm.page(obj));
                }
            }
        }
    }
    if pages.is_empty() {
        return Err("没有在这个 .one 文件里找到页面内容（可能是空分区或暂不支持的页面结构）".into());
    }
    let warnings = std::mem::take(&mut store.warnings);
    Ok(OneDoc {
        title: doc_title,
        pages,
        warnings,
    })
}

/// 把解析结果里的图片原始字节替换为附件库资产名（供命令层调用）
pub fn store_images(doc: &mut OneDoc, dir: &std::path::Path) -> Result<(), String> {
    crate::store::ensure_layout(dir)?;
    for page in doc.pages.iter_mut() {
        let mut kept: Vec<OneBlock> = Vec::with_capacity(page.blocks.len());
        for mut b in page.blocks.drain(..) {
            if let Some(raw) = b.raw_image.take() {
                if let Some((ext, mime)) = image_kind(&raw) {
                    let asset = crate::store::put_asset(dir, &raw, ext)?;
                    b.asset = Some(asset);
                    b.mime = Some(mime.to_string());
                } else {
                    continue;
                }
            }
            if b.kind == "image" && b.asset.is_none() {
                continue;
            }
            kept.push(b);
        }
        page.blocks = kept;
    }
    Ok(())
}

/// 仅为测试/调试：图片字节转 data URL
#[allow(dead_code)]
pub fn data_url(bytes: &[u8], mime: &str) -> String {
    format!("data:{};base64,{}", mime, base64::engine::general_purpose::STANDARD.encode(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    const SIMPLE_TABLE: &[u8] = include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/SimpleTable.one"));
    const ISSUE_SUBPAGES: &[u8] = include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/Issue1Subpages.one"));
    const FORMATTED: &[u8] = include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/FormattedRichText.one"));
    const HISTORY: &[u8] = include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/SimpleHistory.one"));

    fn text_of(doc: &OneDoc) -> String {
        let mut s = String::new();
        for p in &doc.pages {
            s.push_str(&p.title);
            s.push('\n');
            for b in &p.blocks {
                s.push_str(&b.text);
                if let Some(rows) = &b.rows {
                    for r in rows {
                        s.push_str(&r.join(" | "));
                        s.push('\n');
                    }
                }
                s.push('\n');
            }
        }
        s
    }

    #[test]
    fn rejects_non_onenote_and_too_small_inputs() {
        assert!(parse(b"short", "a.one").is_err());
        let mut junk = vec![0u8; 2048];
        junk[0..4].copy_from_slice(b"PK\x03\x04");
        let err = parse(&junk, "a.one").unwrap_err();
        assert!(err.contains("不是有效的 OneNote"), "{err}");
        // .onetoc2 类型
        let mut toc = vec![0u8; 2048];
        toc[0..16].copy_from_slice(&guid_le(TOC_TYPE));
        let err = parse(&toc, "a.onetoc2").unwrap_err();
        assert!(err.contains(".onetoc2"), "{err}");
        // 包格式
        let mut pkg = vec![0u8; 2048];
        pkg[0..16].copy_from_slice(&guid_le(ONE_TYPE));
        pkg[48..64].copy_from_slice(&guid_le(PACKAGE_FORMAT));
        let err = parse(&pkg, "a.one").unwrap_err();
        assert!(err.contains("包格式"), "{err}");
    }

    fn guid_le(s: &str) -> [u8; 16] {
        let hex: String = s.chars().filter(|c| *c != '-').collect();
        let mut raw = [0u8; 16];
        for i in 0..16 {
            raw[i] = u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).unwrap();
        }
        // 字节序：前 3 段按小端存放
        let mut out = [0u8; 16];
        out[0..4].copy_from_slice(&[raw[3], raw[2], raw[1], raw[0]]);
        out[4..6].copy_from_slice(&[raw[5], raw[4]]);
        out[6..8].copy_from_slice(&[raw[7], raw[6]]);
        out[8..16].copy_from_slice(&raw[8..16]);
        out
    }

    #[test]
    fn parse_simple_table_has_table_rows() {
        let doc = parse(SIMPLE_TABLE, "SimpleTable.one").expect("parse SimpleTable.one");
        assert!(!doc.pages.is_empty());
        let all: Vec<&OneBlock> = doc.pages.iter().flat_map(|p| p.blocks.iter()).collect();
        assert!(all.iter().any(|b| b.kind == "table"), "expected a table block, got: {:?}", text_of(&doc));
        let t = all.iter().find(|b| b.kind == "table").unwrap();
        let rows = t.rows.as_ref().unwrap();
        assert!(rows.len() >= 2, "rows: {rows:?}");
        let joined = rows.iter().flatten().cloned().collect::<Vec<_>>().join(" ");
        println!("SimpleTable rows: {rows:?}\nTitle: {}", doc.title);
        assert!(!joined.trim().is_empty());
    }

    #[test]
    fn parse_formatted_rich_text_keeps_text_and_formatting() {
        let doc = parse(FORMATTED, "FormattedRichText.one").expect("parse FormattedRichText.one");
        assert!(!doc.pages.is_empty());
        let text = text_of(&doc);
        println!("FormattedRichText text:\n{text}");
        assert!(text.chars().filter(|c| !c.is_whitespace()).count() > 20);
        let html: String = doc
            .pages
            .iter()
            .flat_map(|p| p.blocks.iter())
            .filter_map(|b| b.html.clone())
            .collect();
        assert!(html.contains("<b>") || html.contains("<i>") || html.contains("<u>") || html.contains("<a "), "html: {html}");
    }

    #[test]
    fn parse_subpages_and_history() {
        let doc = parse(ISSUE_SUBPAGES, "Issue1Subpages.one").expect("parse Issue1Subpages.one");
        println!("Issue1Subpages: {} pages, title={}\n{}", doc.pages.len(), doc.title, text_of(&doc));
        assert!(!doc.pages.is_empty());
        let doc2 = parse(HISTORY, "SimpleHistory.one").expect("parse SimpleHistory.one");
        println!("SimpleHistory: {} pages, title={}\n{}", doc2.pages.len(), doc2.title, text_of(&doc2));
        assert!(!doc2.pages.is_empty());
    }

    /// 调试用：解析任意本地 .one 文件（不纳入版本库的样例）：
    ///   INKNOTE_ONE_FILE=path/to/x.one cargo test --lib parse_external_file -- --ignored --nocapture
    #[test]
    #[ignore]
    fn parse_external_file() {
        let path = std::env::var("INKNOTE_ONE_FILE").expect("set INKNOTE_ONE_FILE");
        let data = std::fs::read(&path).expect("read file");
        let doc = parse(&data, &path).expect("parse .one");
        println!("title={} pages={} warnings={:?}", doc.title, doc.pages.len(), doc.warnings);
        for (i, p) in doc.pages.iter().enumerate() {
            println!("--- page {i}: {} (blocks={}, images={})", p.title, p.blocks.len(), p.images);
            for b in &p.blocks {
                match b.kind.as_str() {
                    "table" => println!("[table] {:?}", b.rows),
                    "image" => println!("[image] alt={:?} mime={:?} bytes={}", b.alt, b.mime, b.raw_image.as_ref().map(|x| x.len()).unwrap_or(0)),
                    _ => println!("[{}] {} | html={}", b.kind, b.text.chars().take(80).collect::<String>(), b.html.as_deref().unwrap_or("").chars().take(120).collect::<String>()),
                }
            }
        }
    }

    #[test]
    fn encrypted_marker_produces_friendly_error() {
        // 篡改一个真实文件的头部版本号，应得到明确的不支持提示而不是崩溃
        let mut bad = SIMPLE_TABLE.to_vec();
        bad[64] = 7;
        let err = parse(&bad, "x.one").unwrap_err();
        assert!(err.contains("版本") || err.contains("不支持的"), "{err}");
        // 截断文件
        let err2 = parse(&SIMPLE_TABLE[..SIMPLE_TABLE.len() / 3], "x.one").unwrap_err();
        assert!(!err2.is_empty());
    }
    fn tb(kind: &str, text: &str, children: Vec<Block>) -> Block {
        Block { kind: kind.into(), text: text.into(), children, ..Default::default() }
    }

    #[test]
    fn nested_table_builds_rich_rows_for_grid() {
        let inner = tb("table", "", vec![
            tb("row", "", vec![
                tb("cell", "内1", vec![]),
                tb("cell", "内2", vec![]),
            ]),
            tb("row", "", vec![
                tb("cell", "内3", vec![]),
                tb("cell", "内4", vec![]),
            ]),
        ]);
        let outer = tb("table", "", vec![
            tb("row", "", vec![
                tb("cell", "外A", vec![]),
                tb("cell", "子表说明", vec![inner]),
            ]),
            tb("row", "", vec![
                tb("cell", "外C", vec![]),
                tb("cell", "外D", vec![]),
            ]),
        ]);
        assert!(table_has_nested(&outer));
        let j = table_json(&outer, 0).expect("rich rows");
        assert_eq!(j["cols"], 2);
        assert_eq!(j["rows"][0][0], "外A");
        assert_eq!(j["rows"][0][1]["text"], "子表说明");
        let sub = &j["rows"][0][1]["table"];
        assert_eq!(sub["cols"], 2);
        assert_eq!(sub["pad"], "s");
        assert_eq!(sub["rows"][0][0], "内1");
        assert_eq!(sub["rows"][1][1], "内4");
        assert_eq!(j["rows"][1][1], "外D");
        // 扁平 rows 仍保留（兼容旧路径）
        let flat = table_rows_flat(&outer).unwrap();
        assert_eq!(flat[0][0], "外A");
        assert!(flat[0][1].contains("子表说明") && flat[0][1].contains("内1"));
    }

    #[test]
    fn deep_nested_table_flattens_beyond_third_level() {
        let l4 = tb("table", "", vec![tb("row", "", vec![tb("cell", "第四层", vec![])])]);
        let l3 = tb("table", "", vec![tb("row", "", vec![tb("cell", "L3", vec![l4])])]);
        let l2 = tb("table", "", vec![tb("row", "", vec![tb("cell", "L2", vec![l3])])]);
        let l1 = tb("table", "", vec![tb("row", "", vec![tb("cell", "L1", vec![l2])])]);
        let j = table_json(&l1, 0).expect("json");
        // L1（根）→ L2（子表）→ L3（孙表）共 3 层允许；L4 不再嵌套，摊成文字留在 L3 的单元格里
        assert_eq!(j["rows"][0][0]["text"], "L1");
        let sub2 = &j["rows"][0][0]["table"];
        assert_eq!(sub2["rows"][0][0]["text"], "L2");
        let sub3 = &sub2["rows"][0][0]["table"];
        assert!(sub3.is_object(), "第三层应为子表: {sub3}");
        let cell3 = &sub3["rows"][0][0];
        assert!(cell3.is_string(), "第四层不再嵌套、摊平成文字: {cell3}");
        let t3 = cell3.as_str().unwrap_or("");
        assert!(t3.contains("L3") && t3.contains("第四层"), "摊平文字保留: {t3}");
    }

    #[test]
    fn flat_table_does_not_set_rich_rows() {
        let outer = tb("table", "", vec![tb("row", "", vec![tb("cell", "A", vec![]), tb("cell", "B", vec![])])]);
        assert!(!table_has_nested(&outer));
    }

}
