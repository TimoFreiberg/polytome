(function () {
  var variant = "";
  try {
    var raw = localStorage.getItem("pt:theme-variant");
    if (raw) {
      var parsed = JSON.parse(raw);
      if (typeof parsed === "string") {
        var lower = parsed.toLowerCase();
        if (lower === "light" || lower === "dark") variant = lower;
      }
    }
  } catch (e) {}
  if (!variant) {
    try {
      variant =
        window.matchMedia &&
        window.matchMedia("(prefers-color-scheme: light)").matches
          ? "light"
          : "dark";
    } catch (e) {
      variant = "dark";
    }
  }
  document.documentElement.dataset.variant = variant;
})();
