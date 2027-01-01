//! Reading real PDF files (printed from Chromium, everything invented).
//!
//! Checked by hand with public samples that do not belong to us and are therefore not stored here: Eventim (eventim.de,
//! oeticket.com, ticketcorner.ch, ticketonline.de: `ticketdirect_pattern_eve.pdf` and others) and the sample tickets of
//! Deutsche Bahn (www.bahn.de/angebot/regio/barcode), whose codes are byte-identical with the raw data in the tests of
//! KDE Itinerary.

use pdf::Document;

fn file(name: &str) -> Vec<u8> {
    std::fs::read(format!("{}/tests/data/{name}.pdf", env!("CARGO_MANIFEST_DIR"))).unwrap()
}
fn codes(name: &str, page: usize) -> Vec<(String, String, bool)> {
    let mut l: Vec<_> = Document::open(file(name)).unwrap().codes(page).into_iter().map(|c| (c.format.to_owned(), c.value, c.latin1)).collect();
    l.sort();
    l
}
fn c(format: &str, value: &str) -> (String, String, bool) {
    (format.into(), value.into(), false)
}

#[test]
fn text_with_size_and_columns() {
    let d = Document::open(file("concert")).unwrap();
    assert_eq!(d.pages().len(), 3);
    let l = d.text(1);
    let title = l.iter().max_by(|a, b| a.size.total_cmp(&b.size)).unwrap();
    assert_eq!(title.text, "Die Schwimmenden Otter");
    let date = l.iter().find(|z| z.text == "Freitag, 12. März 2027").unwrap();
    let field = l.iter().find(|z| z.text == "Datum").unwrap();
    assert!((date.y - field.y).abs() < 2.0 && date.x > field.x + field.width);
    assert!(l.iter().any(|z| z.text == "Reihe 3, Sitz 2"));
}

#[test]
fn codes_next_to_ads_and_in_a_scan() {
    assert_eq!(codes("concert", 0), [c("code128", "00014711"), c("qr", "TICKET-2027-0001"), c("qr", "https://example.org/app")]);
    assert_eq!(codes("concert", 2), []);
    assert!(codes("scan", 0).contains(&c("qr", "TICKET-2027-0007")));
    assert!(Document::open(file("scan")).unwrap().text(0).is_empty());
}

#[test]
fn code_at_the_frame() {
    for (page, seats) in [(0, &["1-21", "2-22"][..]), (1, &["3-23"][..])] {
        let mut expected: Vec<_> = seats.iter().map(|s| c("qr", &format!("OTTER-{s}"))).collect();
        expected.insert(0, c("qr", "ORDER-4711"));
        assert_eq!(codes("multiple", page), expected);
    }
}

#[test]
fn all_formats() {
    let expected = [
        c("aztec", "TICKET-4711"), c("code128", "ABC-12345"), c("code39", "AB123456"), c("datamatrix", "M1MUSTER/ANNA"), c("ean13", "4006381333931"),
        c("ean8", "96385074"), c("itf", "12345678"), c("pdf417", "99881 PDF"), c("qr", "Größe Ž 10 €"),
    ];
    assert_eq!(codes("formats", 0), expected);
}

#[test]
fn binary_data_byte_for_byte() {
    let all: String = (0..=255u8).map(char::from).collect();
    assert_eq!(codes("rail", 0), [("aztec".into(), all, true)]);
}

#[test]
fn draw_and_broken() {
    let d = Document::open(file("rail")).unwrap();
    let b = d.draw(0, 600.0).unwrap();
    assert!((b.width() as i32 - 600).abs() <= 1 && b.height() > 840);
    assert!(b.data_as_u8_slice().chunks(4).any(|p| p[0] < 50));
    assert!(d.draw(9, 600.0).is_none());
    assert_eq!(Document::open(b"not a pdf".to_vec()).err(), Some("invalid"));
    let mut half = file("concert");
    half.truncate(9000);
    let _ = Document::open(half).map(|d| (d.text(0).len(), d.codes(0).len()));
}
