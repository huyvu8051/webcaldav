import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect, waitForHydration } from '../fixtures/app'

/**
 * Recordings, produced on purpose.
 *
 * Every other spec here asserts something about the app. This one exists to
 * feed faro-replay-store: a browser session is otherwise a thing you have to
 * sit and perform by hand, and the two signals the viewer cares most about --
 * rage clicks and dead clicks -- had never been seen on real input, because
 * nobody had been frustrated at webcaldav while the recorder was on.
 *
 * Opt-in, and deliberately so. `REPLAY_URL` unset means skipped: a normal
 * `pnpm e2e` should not post to a telemetry endpoint, and a CI run certainly
 * should not do it by accident.
 *
 *   ./scripts/vendor-faro.sh
 *   REPLAY_URL=https://replay.opendiy.vn pnpm exec playwright test replay --project=phone
 *
 * The app name is `webcaldav-e2e`, so these sessions sit in their own prefix
 * in the object store and can be deleted without touching real ones.
 */
const REPLAY_URL = process.env.REPLAY_URL
const APP = 'webcaldav-e2e'

// The bundles the Docker build fetches into the image. Served from here by
// `page.route` rather than from `target/site/pkg`, because `cargo leptos
// serve` rebuilds that directory and deletes whatever it did not put there.
// `__dirname`, not `import.meta`: this project compiles the specs as
// CommonJS and `import.meta` is a syntax error there, which Playwright
// reports as "No tests found" rather than as the parse failure it is.
const FARO_DIR = join(__dirname, '..', '.faro')
const FARO_FILES = {
  '**/pkg/faro-web-sdk.js': join(FARO_DIR, 'faro-web-sdk.js'),
  '**/pkg/faro-replay.js': join(FARO_DIR, 'faro-replay.js'),
} as const

test.describe('replay recordings', () => {
  test.skip(!REPLAY_URL, 'set REPLAY_URL to record sessions into a replay store')

  // Fail here, loudly, rather than at the first assertion: without the
  // bundles `faro-init.js` returns early and the run records nothing while
  // every step still passes.
  test.beforeAll(() => {
    for (const file of Object.values(FARO_FILES)) {
      expect(existsSync(file), `missing ${file} -- run ./scripts/vendor-faro.sh`).toBe(true)
    }
  })

  test.beforeEach(async ({ page }) => {
    for (const [pattern, file] of Object.entries(FARO_FILES)) {
      const body = readFileSync(file)
      await page.route(pattern, (route) =>
        route.fulfill({ status: 200, contentType: 'text/javascript', body }),
      )
    }

    await page.addInitScript(
      ([app, replay]) => {
        // Read by the inline script in <head>, which merges rather than
        // assigns. Errors and vitals go nowhere on purpose: this run is for
        // recordings, and pointing them at production Alloy would file a
        // fortnight of synthetic page loads under the real app.
        ;(window as unknown as { __FARO__: unknown }).__FARO__ = {
          app,
          version: 'e2e',
          replayUrl: `${replay}/chunks`,
          url: 'http://127.0.0.1:1/collect',
        }
      },
      [APP, REPLAY_URL!] as const,
    )
    // Swallow the deliberately-dead errors transport rather than letting it
    // retry noisily for the length of the test.
    await page.route('**/collect', (route) => route.fulfill({ status: 202, body: '' }))
  })

  /** The session id Faro settled on, which is where the chunks will be. */
  async function sessionId(page: import('@playwright/test').Page): Promise<string> {
    const id = await page.evaluate(() => {
      const faro = (window as any).GrafanaFaroWebSdk?.faro
      return faro?.api?.getSession?.()?.id ?? null
    })
    expect(id, 'Faro did not start -- run ./scripts/vendor-faro.sh first').toBeTruthy()
    return id as string
  }

  /**
   * The recorder batches, and a batch in flight when the page closes is a
   * batch that never arrives. Give it a beat and then confirm from the
   * server, which is the only answer that counts.
   */
  async function expectStored(page: import('@playwright/test').Page, id: string) {
    await page.waitForTimeout(3000)
    await expect
      .poll(
        async () => {
          const res = await page.request.get(`${REPLAY_URL}/replay/${APP}/${id}`)
          if (!res.ok()) return 0
          return ((await res.json()) as { chunks: unknown[] }).chunks.length
        },
        { message: `no chunks stored for ${APP}/${id}`, timeout: 20_000 },
      )
      .toBeGreaterThan(5)
  }

  test('an ordinary journey', async ({ page }) => {
    await page.goto('/')
    await waitForHydration(page)
    const id = await sessionId(page)

    // Walk the connect form the way somebody would.
    for (const preset of ['Nextcloud', 'Radicale', 'Fastmail', 'opendiy']) {
      await page.locator(`[data-testid="preset"][data-preset="${preset}"]`).click()
      await page.waitForTimeout(400)
    }
    await page.getByTestId('username').fill('alice@example.com')
    await page.getByTestId('server-url').click()
    // `mouse.wheel` throws on mobile WebKit, which is this project's default
    // device. Scrolling the window produces the same rrweb Scroll events.
    await page.evaluate(() => window.scrollTo({ top: 400 }))
    await page.waitForTimeout(600)
    await page.evaluate(() => window.scrollTo({ top: 0 }))

    await expectStored(page, id)
    console.log(`clean    ${REPLAY_URL}/view/${APP}/${id}`)
  })

  test('a frustrated journey: rage clicks on one control', async ({ page }) => {
    await page.goto('/')
    await waitForHydration(page)
    const id = await sessionId(page)

    // Six clicks on the same chip inside a second. Re-selecting a chip that
    // is already selected changes nothing, so this is both rage by Sentry's
    // definition and genuinely unproductive -- which is the point.
    const chip = page.locator('[data-testid="preset"][data-preset="opendiy"]')
    await chip.click()
    await page.waitForTimeout(1200)
    for (let i = 0; i < 6; i++) {
      await chip.click()
      await page.waitForTimeout(120)
    }
    // The detector will not judge a click in the last seven seconds of a
    // recording, so the session has to outlive the clicking.
    await page.waitForTimeout(9000)

    await expectStored(page, id)
    console.log(`rage     ${REPLAY_URL}/view/${APP}/${id}`)
  })

  test('a dead click: a control that answers with nothing', async ({ page }) => {
    await page.goto('/')
    await waitForHydration(page)
    const id = await sessionId(page)

    // Submit with the form empty. The button is actionable, the click is
    // real, and the app does not change the DOM for it -- which is exactly
    // the shape a dead click is meant to catch.
    await page.getByTestId('connect-submit').click({ force: true }).catch(() => {})

    // Then, eight seconds later, something unrelated.
    //
    // Not decoration. A dead click is defined by silence, and silence is
    // also what ends a recording -- so a click with nothing after it is
    // indistinguishable from a recording that was cut short, and the viewer
    // refuses to judge the last seven seconds for exactly that reason. The
    // first version of this test waited quietly and produced a recording one
    // second long in which the dead click was invisible.
    //
    // A viewport change is not a response to the click (only a mutation,
    // navigation or scroll is) and it is outside the window anyway, so all
    // it does is give the recording a tail.
    await page.waitForTimeout(8000)
    const vp = page.viewportSize()!
    await page.setViewportSize({ width: vp.width, height: vp.height - 1 })
    await page.waitForTimeout(2000)

    await expectStored(page, id)
    console.log(`dead     ${REPLAY_URL}/view/${APP}/${id}`)
  })
})
