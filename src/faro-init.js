(function () {
  var C = window.__FARO__ || {};
  var F = window.GrafanaFaroWebSdk, R = window.GrafanaFaroInstrumentationReplay;
  // Both bundles are same-origin and non-deferred, so this only fails if a
  // blocker ate them. Telemetry must never be the reason a page breaks.
  if (!F || !R) return;

  // Replay goes to its own service, everything else stays on Alloy.
  //
  // Split here rather than behind one endpoint on purpose: recording is
  // ~99% of the bytes and 0% of what an alert fires on, and a fan-out in
  // front of Alloy would put errors and web vitals behind a service that
  // did not exist last week.
  var REPLAY_EVENT = "faro.session_recording.event";
  var isReplay = function (item) {
    return item.type === F.TransportItemType.EVENT
      && item.payload
      && item.payload.name === REPLAY_EVENT;
  };

  // A FetchTransport that drops what is not its half.
  //
  // `send` is wrapped on the instance rather than subclassed: the class
  // keeps a delivery queue, a retry policy and a promise buffer in its
  // constructor, and a subclass that gets any of that wrong fails the way
  // this whole area fails -- silently, with isRecording still true.
  var split = function (opts, keep) {
    var t = new F.FetchTransport(opts);
    var deliver = t.send.bind(t);
    t.send = function (items) {
      var mine = items.filter(keep);
      if (mine.length) return deliver(mine);
    };
    return t;
  };

  var faro = F.initializeFaro({
    app: { name: C.app || "webcaldav", version: C.version || "0", environment: "production" },

    transports: [
      split(
        {
          url: C.url || "https://faro.opendiy.vn/collect",
          // Off, and not by oversight.
          //
          // Turning it on makes the SDK send `Content-Encoding: gzip`, and
          // Alloy's faro.receiver does not decompress a request body -- it
          // reads the gzip bytes as JSON and refuses them. Grafana Cloud's
          // collector handles it; the OSS receiver does not. Measured end to
          // end: with it on, every payload from every app was dropped and the
          // only evidence anywhere was "Delivery retries exhausted" in a
          // console nobody watches.
          requestCompression: false,
        },
        function (item) { return !isReplay(item); }
      ),
      split(
        {
          url: C.replayUrl || "https://replay.opendiy.vn/chunks",
          // On here, because this endpoint is ours and it decompresses.
          // Worth the difference on this channel specifically: 307KB raw
          // against 66KB gzipped over the same 43 seconds, and this is the
          // channel carrying almost all of it.
          requestCompression: true,
        },
        isReplay
      ),
    ],

    // Not decorative: without a session the replay instrumentation reports
    // `isRecordingSessionEligible() === false`, `startRecording()` still
    // resolves, and nothing is ever recorded. Measured, not guessed.
    sessionTracking: { enabled: true, samplingRate: 1 },

    // `console.log` included, `debug` and `trace` not.
    //
    // The SDK's default also disables LOG, which made the replay viewer's
    // console tab silently omit the most common console call in the
    // language -- a session where someone had logged four things showed an
    // empty tab. debug and trace stay off: they are the levels people leave
    // behind in loops.
    //
    // The cost is real and accepted: every console.log from every visitor
    // now goes to Loki, so anything dumped there while debugging is
    // retained for seven days.
    consoleInstrumentation: {
      disabledLevels: [F.LogLevel.DEBUG, F.LogLevel.TRACE],
    },

    instrumentations: [
      // On, with the SDK's default levels -- which disable DEBUG, TRACE and
      // LOG, so `console.log` is not captured. That is the noisy half and
      // the half most likely to carry something a developer dumped while
      // debugging; info, warn and error are the half worth keeping.
      //
      // `console.error` arrives as an exception rather than a log line,
      // prefixed "console.error: ", which is why the error feed has entries
      // nothing ever threw.
      ...F.getWebInstrumentations({ captureConsole: true }),
      new R.ReplayInstrumentation({
        // Input values only.
        //
        // `maskTextSelector: null` is the line that does it, and deleting
        // the option does NOT: `*` is this instrumentation's own default,
        // not rrweb's, and the options are a spread over those defaults.
        // Removing the line and deploying changed nothing -- the recorder
        // still reported `maskTextSelector: "*"` -- which is why it is set
        // explicitly rather than left out.
        //
        // With `*`, a replay of this app was a page of asterisks: enough to
        // see where someone clicked, useless for seeing what they were
        // looking at when they did.
        maskTextSelector: null,
        //
        // What that costs, plainly: a recording now shows real calendar
        // contents -- event titles, locations, who someone is meeting. The
        // Privacy page does not mention session recording yet, and that gap
        // matters more with this off than it did with it on.
        //
        // `maskAllInputs` stays, so what someone types is still replaced
        // before it leaves the browser. That covers the CalDAV password on
        // the connect form, which is the one value here that is a secret
        // rather than merely private.
        maskAllInputs: true,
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

  // Strip the query string off every signal's page URL.
  //
  // `sanitizeMetaHref` on the replay instrumentation covers the href inside
  // an rrweb Meta event and nothing else. `meta.page.url` is attached by the
  // SDK to every log line, exception, measurement and event, and it carries
  // the query string verbatim.
  //
  // That is not hypothetical: webcaldav's connect form puts the CalDAV
  // account name in `?server=...&username=...`, and five lines carrying a
  // real account name were found in Loki before this existed. The server
  // side already logs `uri().path()` for the same reason; this is the half
  // that was missed.
  //
  // A beforeSend hook rather than per-instrumentation options, because it
  // sees every item whichever instrumentation produced it -- including ones
  // added later.
  faro.transports.addBeforeSendHooks(function (item) {
    var url = item && item.meta && item.meta.page && item.meta.page.url;
    if (typeof url === "string") {
      var cut = url.indexOf("?");
      if (cut !== -1) item.meta.page.url = url.slice(0, cut);
    }
    return item;
  });

  // Keeps the 1.7KB client's one advantage: an error that happens before or
  // outside Faro's own instrumentation still gets reported.
  window.addEventListener("error", function (e) {
    if (!e.error) return;
    faro.api.pushError(e.error);
  });
})();
