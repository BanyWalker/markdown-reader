// Exercise the filesystem scan independently of the desktop runtime.
#[path = "../src/directory.rs"]
mod directory;

use directory::{collect_reader_paths, DirectoryRead};
use std::{
    fs,
    time::{SystemTime, UNIX_EPOCH},
};

#[test]
fn single_file_scan_returns_one_level_at_a_time() {
    let root = std::env::temp_dir().join(format!(
        "md-reader-scan-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir(&root).unwrap();
    let child = root.join("notes");
    let nested = child.join("nested");
    fs::create_dir_all(&nested).unwrap();
    fs::create_dir(root.join(".git")).unwrap();
    let opened = root.join("main.md");
    let sibling = root.join("other.txt");
    let deep = nested.join("deep.MD");
    for path in [
        &opened,
        &sibling,
        &deep,
        &child.join("image.png"),
        &root.join(".git/skip.md"),
    ] {
        fs::write(path, "test").unwrap();
    }

    let first =
        collect_reader_paths(&root, &DirectoryRead::FirstLevel(root.join("MAIN.md"))).unwrap();
    let second = collect_reader_paths(&child, &DirectoryRead::Child).unwrap();
    let third = collect_reader_paths(&nested, &DirectoryRead::Child).unwrap();
    let recursive = collect_reader_paths(&root, &DirectoryRead::Recursive).unwrap();
    fs::remove_dir_all(&root).unwrap();

    assert_eq!(first, (vec![sibling.clone()], vec![child]));
    assert_eq!(second, (vec![], vec![nested]));
    assert_eq!(third, (vec![deep.clone()], vec![]));
    assert_eq!(recursive, (vec![opened, deep, sibling], vec![]));
}
