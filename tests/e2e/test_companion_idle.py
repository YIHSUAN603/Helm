"""甲板寵物停著時不跑逐幀迴圈，但照常播動畫；行為一變立刻醒來走動。

防的是：常駐的 requestAnimationFrame 迴圈讓停著的寵物吃掉約 7–11% 主執行緒；
以及改成睡眠排程後，某個輸入忘了叫醒牠（畫面凍住）。
"""

import sys

from harness import Results, boot, dev_server, fresh_page
from playwright.sync_api import sync_playwright

# 只數寵物以外也很安靜的呼叫：app 本身每秒一兩次。
COUNT_RAF = """window.__raf = 0;
const raf = window.requestAnimationFrame.bind(window);
window.requestAnimationFrame = (f) => { window.__raf++; return raf(f); };
// 寵物睡眠排程的計時器（回呼名為 wake）。
window.__wakes = 0;
const later = window.setTimeout.bind(window);
window.setTimeout = (f, ms, ...rest) => {
  if (f && f.name === 'wake') window.__wakes++;
  return later(f, ms, ...rest);
};
// 固定在白天：夜裡速度減半，換格次數會不同。
Date.prototype.getHours = () => 12;"""

# 量 ms 毫秒內換了幾格（每格 140ms，比 MAX_STEP_MS 長）。
CHANGES = """([el, ms]) => new Promise(done => {
  let prev = el.style.backgroundPosition, n = 0;
  const o = new MutationObserver(() => {
    if (el.style.backgroundPosition !== prev) { prev = el.style.backgroundPosition; n++; }
  });
  o.observe(el, { attributes: true, attributeFilter: ['style'] });
  setTimeout(() => { o.disconnect(); done(n); }, ms);
})"""

# 下一次換格時的動畫相位：欄號 - 經過的格數（mod 6），底層動畫照常走就不會變。
PHASE = """el => new Promise((done, fail) => {
  const timeout = setTimeout(() => {
    o.disconnect();
    fail(new Error('2 秒內沒有換格'));
  }, 2000);
  const o = new MutationObserver(() => {
    clearTimeout(timeout);
    o.disconnect();
    const col = Math.round(-parseFloat(el.style.backgroundPosition) / el.offsetWidth);
    done((((col - performance.now() / 140) % 6) + 6) % 6);
  });
  o.observe(el, { attributes: true, attributeFilter: ['style'] });
})"""

LOOK_ROWS = """async rows => {
  const { useCompanionStore } = await import('/src/store/companion.ts');
  useCompanionStore.setState({ spriteRows: rows });
}"""

SEED = """async () => {
  const { useCompanionStore } = await import('/src/store/companion.ts');
  const { defaultCompanion } = await import('/src/companion/progress.ts');
  useCompanionStore.setState({
    data: { ...defaultCompanion(), unlockedAt: 1, deckX: 0.5 },
  });
}"""


def main() -> int:
    r = Results()
    with dev_server(), sync_playwright() as p:
        browser = p.chromium.launch()
        ctx, page = fresh_page(browser)
        page.add_init_script(COUNT_RAF)
        boot(page)
        page.evaluate(SEED)
        pet = page.locator(".companion-pet")
        wrap = page.locator(".companion-pet-wrap")
        pet.wait_for()
        page.wait_for_timeout(1500)

        def cells(ms: int = 900) -> int:
            seen = set()
            for _ in range(ms // 70):
                seen.add(pet.evaluate("e => e.style.backgroundPosition"))
                page.wait_for_timeout(70)
            return len(seen)

        def left() -> float:
            return wrap.bounding_box()["x"]

        def rafs(ms: int = 2000) -> int:
            before = page.evaluate("window.__raf")
            page.wait_for_timeout(ms)
            return page.evaluate("window.__raf") - before

        r.check("停著也有在動畫", cells() > 1)
        count = rafs()
        r.check("停著不跑逐幀迴圈", count < 20, f"2 秒內 {count} 次 rAF")
        changes = page.evaluate(CHANGES, [pet.element_handle(), 2800])
        r.check("睡眠超過 100ms 仍是原速", 17 <= changes <= 23, f"2.8 秒換了 {changes} 格，應約 20")
        # 先確認計數器真的在數，下面的「不增加」才有意義。
        wakes = page.evaluate("window.__wakes")
        page.wait_for_timeout(960)
        r.check("停著時按格喚醒", page.evaluate("window.__wakes") - wakes > 3)

        # 游標在附近（不在身上）：畫面固定是轉頭那一格。
        page.evaluate(LOOK_ROWS, 11)
        page.wait_for_timeout(300)
        phase = pet.evaluate(PHASE)
        box = pet.bounding_box()
        page.mouse.move(box["x"] + box["width"] / 2, box["y"] + 120)
        page.wait_for_timeout(300)
        wakes = page.evaluate("window.__wakes")
        # 9 格的時間：若動畫停住沒補算，相位會差 3 格。
        page.wait_for_timeout(960)
        r.eq("固定看向游標時不喚醒", page.evaluate("window.__wakes") - wakes, 0)
        page.mouse.move(5, 880)
        drift = (pet.evaluate(PHASE) - phase) % 6
        r.check("看完接回原本的動畫進度", min(drift, 6 - drift) < 1.2, f"相位差 {drift:.2f} 格")
        page.evaluate(LOOK_ROWS, 9)
        page.wait_for_timeout(300)

        pet.hover()
        page.wait_for_timeout(100)
        r.eq("游標停在身上時暫停", cells(), 1)
        page.mouse.move(5, 880)
        r.check("游標移開後繼續", cells() > 1)

        home = left()
        page.set_viewport_size({"width": 1100, "height": 900})
        page.wait_for_timeout(1500)
        r.check("甲板變窄後走回停留點並停下", rafs(1000) < 10)
        r.check("停留點跟著甲板移動", left() < home)

        page.emulate_media(reduced_motion="reduce")
        page.wait_for_timeout(200)
        r.eq("減少動態：停在第一格", cells(), 1)
        page.emulate_media(reduced_motion="no-preference")
        r.check("取消減少動態後繼續", cells() > 1)

        hide = """hidden => {
          Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
          document.dispatchEvent(new Event('visibilitychange'));
        }"""
        page.evaluate(hide, True)
        r.eq("視窗隱藏時不更新", cells(), 1)
        page.evaluate(hide, False)
        r.check("回到前景後繼續", cells() > 1)

        # 閒置夠久 → 行為換成散步。
        start = left()
        page.evaluate("""async () => {
          const now = Date.now.bind(Date);
          Date.now = () => now() + 6 * 60_000;
          const { useCompanionStore } = await import('/src/store/companion.ts');
          useCompanionStore.setState({ knockedOut: [] });
        }""")
        page.wait_for_timeout(800)
        r.check("行為改變後開始走", abs(left() - start) > 10, f"{start} -> {left()}")
        r.check("走動時逐幀更新", rafs(1000) > 30)

        # 散步中隱藏、甲板縮放、再回來：背景期間不能推進位置。
        before = left()
        page.evaluate(hide, True)
        page.wait_for_timeout(3000)
        page.set_viewport_size({"width": 1099, "height": 900})
        page.wait_for_timeout(500)
        page.evaluate(hide, False)
        moved = abs(left() - before)
        r.check("隱藏時縮放甲板，寵物留在原地", moved < 30, f"移動了 {moved:.0f}px")

        ctx.close()
        browser.close()
    return r.report("companion_idle")


if __name__ == "__main__":
    sys.exit(main())
