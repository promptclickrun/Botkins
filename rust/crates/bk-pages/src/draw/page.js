// The Mac's own WebKit, run with `osascript -l JavaScript page.js <job.json>`: loads each view's document
// off screen with the network blocked, and writes its pictures. Prints one JSON line.
ObjC.import('Cocoa');
ObjC.import('WebKit');

function run(argv) {
  const job = JSON.parse(ObjC.unwrap($.NSString.stringWithContentsOfFileEncodingError(argv[0], $.NSUTF8StringEncoding, $())));
  $.NSApplication.sharedApplication.setActivationPolicy($.NSApplicationActivationPolicyProhibited);
  const turn = (seconds) => $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(seconds));
  const spin = (until, limit) => {
    const end = Date.now() + limit;
    while (!until() && Date.now() < end) turn(0.05);
    return until();
  };

  // A page reaches no network: every address that isn't in the document is blocked.
  let rules = null;
  let refused = null;
  const list = JSON.stringify(['^https?:', '^wss?:', '^ftp:', '^file:'].map((filter) => ({ trigger: { 'url-filter': filter }, action: { type: 'block' } })));
  $.WKContentRuleListStore.defaultStore.compileContentRuleListForIdentifierEncodedContentRuleListCompletionHandler('botkins-page-check', list, function (made, error) {
    if (!made.isNil()) rules = made;
    else refused = error.isNil() ? 'no rules' : ObjC.unwrap(error.localizedDescription);
  });
  spin(() => rules !== null || refused !== null, 10000);
  if (!rules) throw new Error('This Mac\u2019s WebKit can\u2019t block the network: ' + (refused || 'no answer'));

  const shots = job.views.map((view) => {
    const config = $.WKWebViewConfiguration.alloc.init;
    config.websiteDataStore = $.WKWebsiteDataStore.nonPersistentDataStore;
    config.userContentController.addContentRuleList(rules);
    const frame = $.NSMakeRect(0, 0, view.width, view.height);
    const web = $.WKWebView.alloc.initWithFrameConfiguration(frame, config);
    const win = $.NSWindow.alloc.initWithContentRectStyleMaskBackingDefer($.NSMakeRect(-20000, -20000, view.width, view.height), 0, $.NSBackingStoreBuffered, false);
    win.contentView = web;
    const html = $.NSString.stringWithContentsOfFileEncodingError(view.document, $.NSUTF8StringEncoding, $());
    web.loadHTMLStringBaseURL(html, $());
    const ask = (script) => {
      let answer = null;
      web.evaluateJavaScriptCompletionHandler(script, function (result) {
        answer = result.isNil() ? '' : String(ObjC.unwrap(result));
      });
      if (!spin(() => answer !== null, 10000)) throw new Error('The page stopped answering.');
      return answer;
    };
    const picture = (path) => {
      let done = null;
      const shot = $.WKSnapshotConfiguration.alloc.init;
      shot.snapshotWidth = $.NSNumber.numberWithDouble(view.width * view.scale);
      web.takeSnapshotWithConfigurationCompletionHandler(shot, function (image) {
        if (image.isNil()) {
          done = false;
          return;
        }
        const bitmap = $.NSBitmapImageRep.imageRepWithData(image.TIFFRepresentation);
        const jpeg = bitmap.representationUsingTypeProperties($.NSBitmapImageFileTypeJPEG, $({ NSImageCompressionFactor: 0.8 }));
        done = jpeg.writeToFileAtomically(path, true);
      });
      if (!spin(() => done !== null, 10000) || !done) throw new Error('WebKit gave no picture of the page.');
    };
    spin(() => !web.isLoading, 20000);
    spin(() => false, 700);
    const metrics = ask(job.metrics);
    picture(view.out);
    let after = null;
    const missed = [];
    if (view.taps.length) {
      view.taps.forEach((tap) => {
        if (ask(tap.script) !== 'ok') missed.push(tap.selector);
        spin(() => false, 400);
      });
      picture(view.after);
      after = ask(job.metrics);
    }
    return { metrics, after, missed };
  });
  return JSON.stringify(shots);
}
