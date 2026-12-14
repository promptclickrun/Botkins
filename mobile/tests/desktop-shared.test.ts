// Run shared rules for local and phone-only test runs. When both packages
// are in CI the desktop partitions already run these exact files.
import "../../desktop/test/child-work-tree.test.mjs";
import "../../desktop/test/context-rail.test.mjs";
import "../../desktop/test/image-gen-view.test.mjs";
import "../../desktop/test/inbox-weather.test.mjs";
import "../../desktop/test/pull-request.test.mjs";
import "../../desktop/test/work-story.test.mjs";
