// Space de Hugging Face que hace de backend ("usuario/nombre" o URL completa).
window.APP_CONFIG = {
  space: location.hostname === "localhost" && location.search.includes("local") ? "http://127.0.0.1:7861/" : "segudlq/comprension-visual-escenas",
  galleryThreshold: 0.45,
};
