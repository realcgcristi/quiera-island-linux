# contributions

hey, prs are welcome. linux fixes, docs, performance work, ui polish, and small fixes all count. if you're unsure where to start, open an issue and tell me what you're thinking.

## sending a pr

1. get the app running from the [readme](README.md#build-and-run).
2. keep your pr focused on one thing. say what you changed and why, and link an issue if there is one.
3. for a linux bug, include your distro, desktop, whether you're using x11 or wayland, and how to reproduce it. screenshots or a quick clip are great for ui changes.
4. run the checks that fit your change and list what you ran in the pr.
5. add your github username to `contributors` in [.github/MAINTAINERS.json](.github/MAINTAINERS.json) if you're new here.

```sh
pnpm test
pnpm build
cargo test --locked --manifest-path src-tauri/Cargo.toml
```

thanks for helping with the linux port. <3
