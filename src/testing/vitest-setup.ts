// Runs before each spec file (angular.json: test → setupFiles).

// Jasmine undid every spyOn after each test. Vitest keeps a vi.spyOn until it is
// restored, and the spec files share one environment, so restore them all here.
afterEach(() => vi.restoreAllMocks());

// jsdom does no layout or scrolling and has no scrollIntoView, which the app calls.
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}
