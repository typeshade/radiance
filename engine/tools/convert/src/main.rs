//! The offline converter of the engine's cluster stores. How to run it: docs/convert.md
mod cache;
mod check;
mod coarse;
mod codec;
mod cover;
mod forest;
mod geom;
mod input;
mod mesh;
mod num;
mod pages;
mod pieces;
mod sample;
mod simplify;
mod skeleton;
mod store;
mod tree;
mod voxel;

use std::path::{Path, PathBuf};
use std::process::ExitCode;

const USAGE: &str = "usage: convert [options] <command>
  tree <tree> <export folder> <out folder>    a tree of trees.json, from its full-resolution export
  forest <out folder> [asset ...]             the other assets, from LOD 0 of the forest's store (default: all of them)
  store <out folder> <built folder> ...       one store from the folders that the other two write
  check <store folder>                        reads a store back and checks it
options:
  --check           read the result of a tree or of a store back
  --trees <file>    the trees (default: tools/hero/trees.json)
  --source <folder> the forest's store (default: the variable ENGINE_STORE, or D:/poc/forest/site)
  --threads <n>     at most n threads (default: one for each processor)
  --cache <folder>  keep finished parts, tubes and levels there, so that a stopped run goes on";

struct Args {
    words: Vec<String>,
    trees: PathBuf,
    source: PathBuf,
    threads: usize,
    cache: cache::Cache,
    check: bool,
}
fn args() -> Result<Args, String> {
    let tools = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let source = std::env::var("ENGINE_STORE").unwrap_or("D:/poc/forest/site".into()).into();
    let mut a = Args { words: vec![], trees: tools.join("hero/trees.json"), source, threads: 0, cache: cache::Cache(None), check: false };
    let mut it = std::env::args().skip(1);
    while let Some(x) = it.next() {
        let mut value = || it.next().ok_or(format!("{x} needs a value"));
        match x.as_str() {
            "--check" => a.check = true,
            "--trees" => a.trees = value()?.into(),
            "--source" => a.source = value()?.into(),
            "--threads" => a.threads = value()?.parse().map_err(|_| "--threads needs a number")?,
            "--cache" => a.cache = cache::Cache(Some(value()?.into())),
            _ if x.starts_with("--") => return Err(format!("no option {x}\n{USAGE}")),
            _ => a.words.push(x),
        }
    }
    Ok(a)
}
fn run() -> tree::Res<()> {
    let a = args()?;
    rayon::ThreadPoolBuilder::new().num_threads(a.threads).build_global()?;
    let words: Vec<&str> = a.words.iter().map(String::as_str).collect();
    let out = match words[..] {
        ["tree", name, src, out] => {
            let trees: serde_json::Value = serde_json::from_slice(&std::fs::read(&a.trees).map_err(|e| format!("{}: {e}", a.trees.display()))?)?;
            let tree = trees.get(name).ok_or_else(|| format!("{} has no tree {name}", a.trees.display()))?.clone();
            tree::build(&tree::TreeJob { src: src.into(), out: out.into(), tree, name: name.into(), cache: a.cache })?;
            out
        }
        ["forest", out, ref ids @ ..] => return forest::run(&a.source, Path::new(out), ids, &a.cache),
        ["store", out, ref from @ ..] if !from.is_empty() => {
            store::build(&a.source, Path::new(out), from)?;
            out
        }
        ["check", dir] => return check::run(Path::new(dir)),
        _ => return Err(USAGE.into()),
    };
    if a.check {
        check::run(Path::new(out))?;
    }
    Ok(())
}
fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("{e}");
            ExitCode::FAILURE
        }
    }
}
