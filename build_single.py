# 產生「單一檔案版」：把 tailwind.js 和所有程式碼塞進一個 HTML，
# 只傳這一個檔案給同事、不用網路也能直接用瀏覽器（Edge / Chrome）打開。
# 同時更新 index.html 裡每個程式檔的版本編號（app.js?v=…，由檔案內容算出）：
# 檔案有改，網址就會變，瀏覽器才不會拿暫存的舊檔來用。每次改完程式、上傳網站前都要執行。
# 用法：python build_single.py
import hashlib, io, re, os
here = os.path.dirname(os.path.abspath(__file__))
index = os.path.join(here, "index.html")
def stamp(m):
    code = io.open(os.path.join(here, m.group(1)), "rb").read().replace(b"\r\n", b"\n")
    return '<script src="%s?v=%s"></script>' % (m.group(1), hashlib.sha256(code).hexdigest()[:10])
old = io.open(index, encoding="utf-8", newline="").read()
new = re.sub(r'<script src="([^"?]+)(?:\?v=[^"]*)?"></script>', stamp, old)
if new != old:
    io.open(index, "w", encoding="utf-8", newline="").write(new)
    print("已更新 index.html 的版本編號")
html = io.open(index, encoding="utf-8").read()
def inline(m):
    src = m.group(1)
    code = io.open(os.path.join(here, src), encoding="utf-8").read()
    code = code.replace("</script", r"<\/script")
    return "<script>/* " + src + " */\n" + code + "\n</script>"
out = re.sub(r'<script src="([^"?]+)\?v=[^"]*"></script>', inline, html)
assert "<script src=" not in out
dst = os.path.join(here, "專案進度系統_單一檔案.html")
io.open(dst, "w", encoding="utf-8").write(out)
print("已產生", dst, round(len(out.encode("utf-8")) / 1024), "KB")
