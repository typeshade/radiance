//! The offline converter of the engine's cluster stores. How to run it: docs/convert.md
mod atlas;
mod cache;
mod check;
mod coarse;
mod codec;
mod cover;
mod forest;
mod geom;
mod gltf;
mod input;
mod mesh;
mod near;
mod num;
mod pages;
mod pieces;
mod sample;
mod simplify;
mod skeleton;
mod solid;
mod store;
mod tree;
mod voxel;

use std::path::{Path, PathBuf};
use std::process::ExitCode;

const USAGE: &str = "usage: convert [options] <command>
  tree <tree> <export folder> <out folder>    a tree of trees.json, from its full-resolution export
  forest <out folder> [asset ...]             the other assets, from LOD 0 of the forest's store (default: all of them)
  solid <id> <file.gltf|glb> <out folder>     a solid scanned mesh (rock, cave wall)
  store <out folder> <built folder> ...       one store from the folders that the others write
  atlas <file.gltf|glb> <out folder> <colour.png> <normal.png> [occlusion.png]
                                              the levels of a scan's pictures, the normal in the model's space
  check <store folder>                        reads a store back and checks it
options:
  --check           read the result of a tree or of a store back
  --trees <file>    the trees (default: tools/hero/trees.json)
  --source <folder> the forest's store (default: the variable ENGINE_STORE, or D:/poc/forest/site)
  --threads <n>     at most n threads (default: one for each processor)
  --cache <folder>  keep finished parts, tubes and levels there, so that a stopped run goes on
options of solid:
  --measure         compare the levels with the source, into build.json
  --hold-borders    an open border keeps each of its vertices at every level (default: it moves within the level's error)
  --clusterlod      the scheme of meshoptimizer's clusterlod, for a comparison
  --drift <w>       how much of the texture's slide along the surface counts as error (default 0: none; 0.125: eight pixels are one)
  --normal <w>, --slide <w>, --group <n>, --again <n>, --no-update    see SolidOpts";

struct Args {
    words: Vec<String>,
    trees: PathBuf,
    source: PathBuf,
    threads: usize,
    cache: cache::Cache,
    check: bool,
    solid: solid::SolidOpts,
}
fn args() -> Result<Args, String> {
    let tools = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let source = std::env::var("ENGINE_STORE").unwrap_or("D:/poc/forest/site".into()).into();
    let mut a = Args { words: vec![], trees: tools.join("hero/trees.json"), source, threads: 0, cache: cache::Cache(None), check: false, solid: Default::default() };
    let mut it = std::env::args().skip(1);
    while let Some(x) = it.next() {
        let mut value = || it.next().ok_or(format!("{x} needs a value"));
        match x.as_str() {
            "--check" => a.check = true,
            "--trees" => a.trees = value()?.into(),
            "--source" => a.source = value()?.into(),
            "--threads" => a.threads = value()?.parse().map_err(|_| "--threads needs a number")?,
            "--cache" => a.cache = cache::Cache(Some(value()?.into())),
            "--measure" => a.solid.measure = true,
            "--hold-borders" => a.solid.lock_borders = true,
            "--no-update" => a.solid.update = false,
            "--clusterlod" => a.solid = solid::SolidOpts { clusterlod: true, lock_borders: false, update: false, normal: 0.5, slide: 0.0, ..a.solid },
            "--normal" => a.solid.normal = value()?.parse().map_err(|_| "--normal needs a number")?,
            "--slide" => a.solid.slide = value()?.parse().map_err(|_| "--slide needs a number")?,
            "--drift" => a.solid.drift = value()?.parse().map_err(|_| "--drift needs a number")?,
            "--again" => a.solid.again = value()?.parse().map_err(|_| "--again needs a number")?,
            "--group" => a.solid.group = value()?.parse().map_err(|_| "--group needs a number")?,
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
        ["solid", id, src, out] => {
            solid::build(&solid::SolidJob { src: src.into(), out: out.into(), id: id.into(), o: a.solid })?;
            out
        }
        ["atlas", mesh, out, colour, normal, ref open @ ..] if open.len() < 2 => {
            return atlas::build(&atlas::AtlasJob { mesh: mesh.into(), out: out.into(), colour: colour.into(), normal: normal.into(), open: open.first().map(|p| p.into()) });
        }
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
