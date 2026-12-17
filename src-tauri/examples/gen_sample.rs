// 生成一张"像真的"考勤表用于验证导入保真度：
// 合并单元格 + 单元格底色 + 边框 + 列宽 + 加粗标题
use rust_xlsxwriter::{Color, Format, FormatAlign, FormatBorder, Workbook};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut wb = Workbook::new();
    let ws = wb.add_worksheet();
    ws.set_name("考勤")?;

    let title = Format::new()
        .set_bold()
        .set_font_size(14)
        .set_background_color(Color::RGB(0xFFF2CC))
        .set_align(FormatAlign::Center);
    let head = Format::new()
        .set_bold()
        .set_background_color(Color::RGB(0x2F5D50))
        .set_font_color(Color::White)
        .set_align(FormatAlign::Center)
        .set_border(FormatBorder::Thin);
    let orange = Format::new()
        .set_background_color(Color::RGB(0xFBE2D5))
        .set_border(FormatBorder::Thin)
        .set_align(FormatAlign::Center);
    let green = Format::new()
        .set_background_color(Color::RGB(0xC6E0B4))
        .set_border(FormatBorder::Thin)
        .set_align(FormatAlign::Center);
    let plain = Format::new().set_border(FormatBorder::Thin).set_align(FormatAlign::Center);

    ws.merge_range(0, 0, 0, 7, "新零售C组考勤 2025-12", &title)?;

    // 两行表头：序号/姓名 纵向合并，12月 横向合并且后代日期列
    ws.merge_range(1, 0, 2, 0, "序号", &head)?;
    ws.merge_range(1, 1, 2, 1, "姓名", &head)?;
    ws.merge_range(1, 2, 1, 5, "12 月", &head)?;
    for (i, d) in ["1日", "2日", "3日", "4日"].iter().enumerate() {
        ws.write_string_with_format(2, 2 + i as u16, *d, &head)?;
    }
    ws.write_string_with_format(1, 6, "应出勤", &head)?;
    ws.write_string_with_format(2, 6, "工时", &head)?;
    ws.write_string_with_format(1, 7, "合计", &head)?;

    let names = ["张三", "李四", "王五", "赵六", "钱七"];
    for (i, name) in names.iter().enumerate() {
        let r = 3 + i as u32;
        ws.write_number_with_format(r, 0, (i + 1) as f64, &plain)?;
        ws.write_string_with_format(r, 1, *name, &plain)?;
        for d in 0..4u16 {
            let v = 8 + ((i * 3 + d as usize) % 4);
            ws.write_number_with_format(r, 2 + d, v as f64, &orange)?;
        }
        ws.write_number_with_format(r, 6, 176.0, &plain)?;
        let f = Format::new()
            .set_background_color(Color::RGB(0xC6E0B4))
            .set_border(FormatBorder::Thin)
            .set_bold()
            .set_align(FormatAlign::Center);
        let formula = format!("=SUM(C{}:F{})", r + 1, r + 1);
        ws.write_formula_with_format(r, 7, formula.as_str(), &f)?;
    }

    // 合计行
    let r = 8;
    ws.merge_range(r, 0, r, 1, "合计", &green)?;
    for c in 2..8u16 {
        let f = Format::new()
            .set_background_color(Color::RGB(0xC6E0B4))
            .set_border(FormatBorder::Thin)
            .set_bold();
        let formula = format!("=SUM({}4:{}{})", (b'A' + c as u8) as char, (b'A' + c as u8) as char, r);
        ws.write_formula_with_format(r, c, formula.as_str(), &f)?;
    }

    ws.set_column_width(0, 6)?;
    ws.set_column_width(1, 10)?;
    for c in 2..6u16 {
        ws.set_column_width(c, 7)?;
    }
    ws.set_column_width(6, 9)?;
    ws.set_column_width(7, 9)?;
    ws.set_row_height(0, 30)?;

    let path = std::env::args().nth(1).unwrap_or_else(|| "sample_kaoqin.xlsx".into());
    wb.save(&path)?;
    println!("written {path}");
    Ok(())
}
