# 產生「單一檔案版」：把 tailwind.js 和所有程式碼塞進一個 HTML，
# 只傳這一個檔案給同事、不用網路也能直接用瀏覽器（Edge / Chrome）打開。
# 用法：python build_single.py
import io, re, os
here = os.path.dirname(os.path.abspath(__file__))
html = io.open(os.path.join(here, "index.html"), encoding="utf-8").read()
def inline(m):
    src = m.group(1)
    code = io.open(os.path.join(here, src), encoding="utf-8").read()
    code = code.replace("</script", r"<\/script")
    return "<script>/* " + src + " */\n" + code + "\n</script>"
out = re.sub(r'<script src="([^"]+)"></script>', inline, html)
assert "<script src=" not in out
dst = os.path.join(here, "專案進度系統_單一檔案.html")
io.open(dst, "w", encoding="utf-8").write(out)
print("已產生", dst, round(len(out.encode("utf-8")) / 1024), "KB")
