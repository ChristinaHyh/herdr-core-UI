//! Puts everything in dist/ (made by build.sh) into the program: name, type, plain bytes, brotli and gzip.
use std::{env, fs, path::{Path, PathBuf}};

fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
    for entry in fs::read_dir(dir).expect("dist/ is missing: run ./build.sh").flatten() {
        let path = entry.path();
        if path.is_dir() { walk(&path, out) } else { out.push(path) }
    }
}

fn main() {
    println!("cargo:rerun-if-changed=dist");
    let root = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap()).join("dist");
    let mut files = Vec::new();
    walk(&root, &mut files);
    files.sort();
    let mut code = String::from("pub static ASSETS: &[Asset] = &[\n");
    for path in files.iter().filter(|p| !matches!(p.extension().and_then(|e| e.to_str()), Some("br" | "gz" | "id"))) {
        let name = path.strip_prefix(&root).unwrap().to_str().unwrap();
        let packed = |ext: &str| {
            let p = PathBuf::from(format!("{}.{ext}", path.display()));
            if p.exists() { format!("Some(include_bytes!({:?}))", p.display().to_string()) } else { "None".into() }
        };
        code += &format!("Asset {{ name: {name:?}, body: include_bytes!({:?}), br: {}, gz: {} }},\n", path.display().to_string(), packed("br"), packed("gz"));
    }
    code += "];\n";
    let id = fs::read_to_string(root.join("build.id")).expect("dist/build.id is missing: run ./build.sh");
    code += &format!("pub const BUILD: &str = {:?};\n", id.trim());
    fs::write(PathBuf::from(env::var("OUT_DIR").unwrap()).join("assets.rs"), code).unwrap();
}
