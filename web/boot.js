// Loads the app. (Kept out of index.html so the page can use a strict
// Content-Security-Policy with no inline scripts.)
(function () {
  function load(src, next) {
    var s = document.createElement('script');
    s.src = src;
    s.onload = next;
    s.onerror = function () {
      document.getElementById('gate').textContent = 'Unable to load The Big Box Group. Refresh the page or check your connection.';
    };
    document.body.appendChild(s);
  }
  load('excel.js', function () { load('app.js'); });
})();
