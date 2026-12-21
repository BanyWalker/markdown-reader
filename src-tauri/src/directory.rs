use std::{
    fs,
    path::{Path, PathBuf},
};

const MARKDOWN_EXTENSIONS: &[&str] = &["md", "markdown", "mdx", "mdown", "mkdn"];
const PLAIN_TEXT_EXTENSIONS: &[&str] = &["txt", "text", "log", "rst"];
const SKIPPED_DIRECTORY_NAMES: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    "out",
    ".tools",
];

fn extension_in(path: &Path, extensions: &[&str]) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| {
            extensions
                .iter()
                .any(|supported| extension.eq_ignore_ascii_case(supported))
        })
}

pub(crate) fn is_supported_text_file(path: &Path) -> bool {
    extension_in(path, MARKDOWN_EXTENSIONS) || is_plain_text_file(path)
}

pub(crate) fn is_plain_text_file(path: &Path) -> bool {
    extension_in(path, PLAIN_TEXT_EXTENSIONS)
}

fn should_skip_directory(path: &Path) -> bool {
    path.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| {
            SKIPPED_DIRECTORY_NAMES
                .iter()
                .any(|skipped| name.eq_ignore_ascii_case(skipped))
        })
}

fn collect_directory_level(
    directory: &Path,
    files: &mut Vec<PathBuf>,
    directories: &mut Vec<PathBuf>,
) -> Result<(), String> {
    let entries = fs::read_dir(directory)
        .map_err(|_| "Unable to read the selected directory.".to_string())?;
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_dir() && !should_skip_directory(&path) {
            directories.push(path);
        } else if file_type.is_file() && is_supported_text_file(&path) {
            files.push(path);
        }
    }
    Ok(())
}

pub(crate) enum DirectoryRead {
    Recursive,
    FirstLevel(PathBuf),
    Child,
}

pub(crate) fn collect_reader_paths(
    directory: &Path,
    mode: &DirectoryRead,
) -> Result<(Vec<PathBuf>, Vec<PathBuf>), String> {
    let mut paths = Vec::new();
    let mut directories = Vec::new();
    collect_directory_level(directory, &mut paths, &mut directories)?;
    match mode {
        DirectoryRead::Recursive => {
            while let Some(child) = directories.pop() {
                // An inaccessible subdirectory shouldn't prevent opening its siblings.
                let _ = collect_directory_level(&child, &mut paths, &mut directories);
            }
            if paths.is_empty() {
                return Err("No Markdown files were found in the selected directory.".to_string());
            }
        }
        DirectoryRead::FirstLevel(opened) => {
            let opened = opened.to_string_lossy().to_lowercase();
            paths.retain(|path| path.to_string_lossy().to_lowercase() != opened);
        }
        DirectoryRead::Child => {}
    }
    paths.sort_by_cached_key(|path| path.to_string_lossy().to_lowercase());
    directories.sort_by_cached_key(|path| path.to_string_lossy().to_lowercase());
    Ok((paths, directories))
}
