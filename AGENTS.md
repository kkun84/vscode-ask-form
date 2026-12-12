# AGENTS.md

## 変更履歴

- 利用者に見える変更を入れる時は、CHANGELOG.mdの`## 未リリース`に項目を足す。書き方は[変更履歴の書き方](docs/changelog.md)に従う。
- `## 未リリース`の見出しとpackage.jsonのversionは書き換えない。正式リリースの時は、ユーザーの指示を待つ。

## anti-slop

- `tools/oxlint/anti-slop/`は、[dmmulroy/anti-slop](https://github.com/dmmulroy/anti-slop)のコミット`63dbb09f73438e550a6991dc6d778f979ffbf183`の`src/`から、`*.test.ts`を除いて写した物。手を入れたら、何を変えたかをこの節に書く。
- 上流を取り込む時は、上流の`skills/install-anti-slop/references/update.md`の手順で差分を確かめて移し、この節のコミットを書き換える。
- `@oxlint/plugins`は`oxlint`と同じ版に固定する。
- anti-slopのルールを無効にしたら、理由をREADMEの「決まり」に書く。
