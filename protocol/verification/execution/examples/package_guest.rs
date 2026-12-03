//! Package the compiled user ELF with the same kernel artifact as upstream 3.1.
use anyhow::{ensure, Result};
use risc0_binfmt::ProgramBinary;
use std::{env, fs};

fn main() -> Result<()> {
    let args: Vec<_> = env::args().collect();
    ensure!(args.len() == 3, "usage: package_guest USER_ELF OUTPUT");
    let elf = fs::read(&args[1])?;
    let image = ProgramBinary::new(&elf, risc0_zkos_v1compat::V1COMPAT_ELF);
    fs::write(&args[2], image.encode())?;
    println!("{}", image.compute_image_id()?);
    Ok(())
}
