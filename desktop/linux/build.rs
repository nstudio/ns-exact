// The metadata built into the library: scripts/build-linux-runtime.mjs names it in NSX_LINUX_METADATA.
fn main() {
    println!("cargo:rerun-if-env-changed=NSX_LINUX_METADATA");
    match std::env::var("NSX_LINUX_METADATA") {
        Ok(path) => println!("cargo:rerun-if-changed={path}"),
        Err(_) => panic!("NSX_LINUX_METADATA names no metadata file: build with scripts/build-linux-runtime.mjs"),
    }
}
