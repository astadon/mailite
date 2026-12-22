// Fail the release job if the signing key or the signed version differs from this build.
use base64::{engine::general_purpose::STANDARD, Engine};
use minisign_verify::{PublicKey, Signature};
use std::{env, fs};

fn decode(value: &str) -> String {
    String::from_utf8(STANDARD.decode(value.trim()).expect("base64")).expect("UTF-8")
}

fn main() {
    let path = env::args().nth(1).expect("package path");
    let config: serde_json::Value =
        serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
    let public = PublicKey::decode(&decode(
        config["plugins"]["updater"]["pubkey"].as_str().unwrap(),
    ))
    .unwrap();
    let signature =
        Signature::decode(&decode(&fs::read_to_string(format!("{path}.sig")).unwrap())).unwrap();
    public
        .verify(&fs::read(path).unwrap(), &signature, true)
        .expect("invalid update signature");
    let version = format!("version:{}", env!("CARGO_PKG_VERSION"));
    assert!(
        signature
            .trusted_comment()
            .split('\t')
            .any(|part| part == version),
        "wrong signed version"
    );
}
