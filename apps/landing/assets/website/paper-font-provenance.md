# Paper hero font fidelity

2026-12-07: Paper get_font_family_info confirms Inter axes opsz14–32 / wght100–900 and italic Newsreader axes opsz6–72 / wght200–800. Existing static application fonts did not reproduce optical-size behavior. These original Google Fonts variable files are scoped to marketing hero/navigation; the rest of the website retains its existing typography.

- Inter-Paper.ttf: https://raw.githubusercontent.com/google/fonts/main/ofl/inter/Inter%5Bopsz,wght%5D.ttf
- Newsreader-PaperItalic.ttf: https://raw.githubusercontent.com/google/fonts/main/ofl/newsreader/Newsreader-Italic%5Bopsz,wght%5D.ttf
- SIL Open Font License copies: ../fonts/Inter-OFL-LICENSE.txt and ../fonts/Newsreader-OFL.txt (relative to assets, actual files assets/fonts).

Files downloaded unchanged. Browser default font-optical-sizing:auto reproduces Paper optical sizes, including Inter opsz32 and Newsreader opsz72 at144px. No screenshot-based text reconstruction or horizontal scaling.
