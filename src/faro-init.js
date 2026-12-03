(function () {
  var C = window.__FARO__ || {};
  var F = window.GrafanaFaroWebSdk, R = window.GrafanaFaroInstrumentationReplay;
  // Both bundles are same-origin and non-deferred, so this only fails if a
  // blocker ate them. Telemetry must never be the reason a page breaks.
  if (!F || !R) return;

  var faro = F.initializeFaro({
    url: C.url || "https://faro.opendiy.vn/collect",
    app: { name: C.app || "webcaldav", version: C.version || "0", environment: "production" },

    // Not decorative: without a session the replay instrumentation reports
    // `isRecordingSessionEligible() === false`, `startRecording()` still
    // resolves, and nothing is ever recorded. Measured, not guessed.
    sessionTracking: { enabled: true, samplingRate: 1 },

    // Off by default in the SDK, which costs 4.6x. Measured on the portal's
    // landing page: 307KB over 43 seconds raw against 66KB gzipped, with
    // the largest single payload 268KB against 57KB. Sentry compresses by
    // default; Faro makes you ask. This uses the browser's own
    // CompressionStream, so there is no worker and no extra bundle.
    requestCompression: true,

    instrumentations: [
      ...F.getWebInstrumentations({ captureConsole: false }),
      new R.ReplayInstrumentation({
        // Every default that hides user data is left alone and written out
        // here so that turning one off is a visible decision rather than an
        // omission. This app shows real calendars: event titles, locations,
        // who someone is meeting.
        maskAllInputs: true,
        maskTextSelector: "*",
        collectFonts: false,
        inlineImages: false,
        inlineStylesheet: false,

        // The URL is the one thing masking does not cover. /connect carries
        // ?server=...&username=..., and the username is the CalDAV account
        // name -- the same reason the server-side TraceLayer records `path`
        // and not the whole URI.
        sanitizeMetaHref: true,

        // Stop after a minute of no interaction rather than recording a tab
        // someone left open on a calendar all afternoon.
        inactivityThresholdMs: 60000,

        // The knob to turn if volume becomes a problem: 0.1 keeps a tenth of
        // sessions. Measured at 92KB/minute gzipped, so a hundred five-minute
        // sessions is about 45MB a day at 1.0.
        samplingRate: 1,
      }),
    ],
  });

  // Keeps the 1.7KB client's one advantage: an error that happens before or
  // outside Faro's own instrumentation still gets reported.
  window.addEventListener("error", function (e) {
    if (!e.error) return;
    faro.api.pushError(e.error);
  });
})();
