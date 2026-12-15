"use strict";

// Registriert Farben/Lager + Little-Greene-Bestellwesen erst nach dem
// globalen JSON-Parser. Die Camper-App wird zuvor als Router eingebunden;
// durch ein zu fruehes Registrieren fehlen sonst EAN und Gewicht im POST.
// Die komplette Farben-Seite ist absichtlich "notranslate": Produkt-, Farb- und
// Basisnamen wie Stock, Hi White, Deep, NCS oder RAL duerfen vom Browser niemals
// uebersetzt werden.
const fs = require("fs");
const path = require("path");
const expressPath = require.resolve("express");
const originalExpress = require("express");
const { registerPaintLiveFix } = require("./paint-live-fix");
const { registerPaintOrderformFix } = require("./paint-orderform-fix");
const { registerPaintWallpaperOrder } = require("./paint-wallpaper-order");
const { registerPaintOrderSummaryFix } = require("./paint-order-summary-fix");
const { registerPaintOrderReview } = require("./paint-order-review");
const { registerPaintLgOrderExcel } = require("./paint-lg-order-excel");
const { registerPaintLgSentOrder } = require("./paint-lg-sent-order");
const { registerPaintInventoryExcel } = require("./paint-inventory-excel");
const { registerPaintLab } = require("./paint-lab");
const { registerPaintCommercial } = require("./paint-commercial");
const { registerPaintInventory } = require("./paint-inventory");
const { registerPaintOutflow } = require("./paint-outflow");
const { registerPaintReturnStock } = require("./paint-return-stock");
const { registerPaintSampleLabelHistory } = require("./paint-sample-label-history");
const { registerPaintCompareExcel } = require("./paint-compare-excel");
const { registerPaintInventoryInsights } = require("./paint-inventory-insights");
const { registerPaintInventoryCounter } = require("./paint-inventory-counter");
const { registerPaintLiveBridge } = require("./paint-live-bridge");
const { registerPaintStockLedgerApi } = require("./paint-stock-ledger-api");
const { registerPaintRuntimeSafety } = require("./paint-runtime-safety");
const { registerPaintMixHistory } = require("./paint-mix-history");
const { registerPaintCatalogSync } = require("./paint-catalog-sync");
const { registerPaintEanReconcile } = require("./paint-ean-reconcile");
const { registerPaintColorStockOverlay } = require("./paint-color-stock-overlay");

function registerPaintHtmlHotfix(app, publicDir) {
  app.get("/admin/paint", (req, res, next) => {
    if (!require("./admin-auth").requireAdmin(req, res)) return;

    // Diese Arbeitsmaske ändert sich laufend und darf nie als alte Browser-
    // oder Proxy-Version weitergereicht werden.
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");

    const file = path.join(publicDir, "paint-lab.html");
    fs.readFile(file, "utf8", (error, html) => {
      if (error) return next(error);
      let fixed = String(html).replace(
        "function showTabhname){",
        "function showTab(name){"
      );

      if (!/name=["']google["'][^>]*notranslate/i.test(fixed)) {
        fixed = fixed.replace("<head>", '<head>\n<meta name="google" content="notranslate">');
      }
      fixed = fixed.replace(/<body(?:\s[^>]*)?>/i, '<body class="notranslate" translate="no">');

      // Altimport ist abgeschlossen. Die Karte wird serverseitig entfernt, damit
      // auch Browser mit altem JavaScript keinen Excel-Neuimport mehr anbieten.
      fixed = fixed.replace(
        /<div class="card"><h2>Excel-Erstimport<\/h2>[\s\S]*?<div id="excelStatus" class="status"><\/div><\/div>/i,
        ""
      );

      if (!fixed.includes("/public/paint-inventory-ui.js")) {
        fixed = fixed.replace("</body>", '<script src="/public/paint-inventory-ui.js?v=20260918-pricelists-2"></script>\n</body>');
      }
      if (!fixed.includes("/public/paint-wallpaper-order-ui.js")) {
        fixed = fixed.replace("</body>", '<script src="/public/paint-wallpaper-order-ui.js?v=20260918-pricelists-1"></script>\n</body>');
      }
      if (!fixed.includes("/public/paint-camera-scan.js")) {
        fixed = fixed.replace("</body>", '<script src="/public/paint-camera-scan.js"></script>\n</body>');
      }
      if (!fixed.includes("/public/paint-inventory-plan-fix.js")) {
        fixed = fixed.replace("</body>", '<script src="/public/paint-inventory-plan-fix.js"></script>\n</body>');
      }
      if (!fixed.includes("/public/paint-inventory-readability.js")) {
        fixed = fixed.replace("</body>", '<script src="/public/paint-inventory-readability.js"></script>\n</body>');
      }
      if (!fixed.includes("/public/paint-scan-compat.js")) {
        fixed = fixed.replace("</body>", '<script src="/public/paint-scan-compat.js?v=20260821-1535"></script>\n</body>');
      }
      if (!fixed.includes("/public/paint-colourant-ean-fix.js")) {
        fixed = fixed.replace("</body>", '<script src="/public/paint-colourant-ean-fix.js?v=20260821-1535"></script>\n</body>');
      }
      if (!fixed.includes("/public/paint-inventory-scan.js")) {
        fixed = fixed.replace("</body>", '<script src="/public/paint-inventory-scan.js?v=20260821-1018"></script>\n</body>');
      }
      if (!fixed.includes("/public/paint-inventory-scan-insights.js")) {
        fixed = fixed.replace("</body>", '<script src="/public/paint-inventory-scan-insights.js?v=20260821-1038"></script>\n</body>');
      }
      if (!fixed.includes("/public/paint-inventory-ist-input.js")) {
        fixed = fixed.replace("</body>", '<script src="/public/paint-inventory-ist-input.js?v=20260821-1535"></script>\n</body>');
      }
      if (!fixed.includes("/public/paint-inventory-counter-fix.js")) {
        fixed = fixed.replace("</body>", '<script src="/public/paint-inventory-counter-fix.js?v=20260821-1152"></script>\n</body>');
      }
      if (!fixed.includes("/public/paint-order-review-ui.js")) {
        fixed = fixed.replace("</body>", '<script src="/public/paint-order-review-ui.js?v=20260821-2211"></script>\n</body>');
      }
      if (!fixed.includes("/public/paint-lg-order-excel-ui.js")) {
        fixed = fixed.replace("</body>", '<script src="/public/paint-lg-order-excel-ui.js?v=20260822-1845"></script>\n</body>');
      }
      if (!fixed.includes("/public/paint-goods-receipt-ui.js")) {
        fixed = fixed.replace("</body>", '<script src="/public/paint-goods-receipt-ui.js?v=20261013-lg-archive-1"></script>\n</body>');
      }
      if (!fixed.includes("/public/paint-lg-sent-order-ui.js")) {
        fixed = fixed.replace("</body>", '<script src="/public/paint-lg-sent-order-ui.js?v=20260923-receipts"></script>\n</body>');
      }
      if (!fixed.includes("/public/paint-return-stock-ui.js")) {
        fixed = fixed.replace("</body>", '<script src="/public/paint-return-stock-ui.js?v=20260924-readable-cards"></script>\n</body>');
      }
      if (!fixed.includes("/public/paint-return-local-hardware-ui.js")) {
        fixed = fixed.replace("</body>", '<script src="/public/paint-return-local-hardware-ui.js?v=20261028-multiline-1"></script>\n</body>');
      }
      if (!fixed.includes("/public/paint-sample-label-ui.js")) {
        fixed = fixed.replace("</body>", '<script src="/public/paint-sample-label-ui.js?v=20261103-history-1"></script>\n</body>');
      }
      if (!fixed.includes("/public/paint-return-enhancements-ui.js")) {
        fixed = fixed.replace("</body>", '<script src="/public/paint-return-enhancements-ui.js?v=20260910-caparol"></script>\n</body>');
      }
      if (!fixed.includes("/public/paint-outflow-ui.js")) {
        fixed = fixed.replace("</body>", '<script src="/public/paint-outflow-ui.js?v=20260825-1135"></script>\n</body>');
      }
      if (!fixed.includes("/public/paint-unmixed-scan-fix.js")) {
        fixed = fixed.replace("</body>", '<script src="/public/paint-unmixed-scan-fix.js?v=20260825-1135"></script>\n</body>');
      }
      if (!fixed.includes("/public/paint-mix-history-ui.js")) {
        fixed = fixed.replace("</body>", '<script src="/public/paint-mix-history-ui.js?v=20261215-article-learning-1"></script>\n</body>');
      }
      if (!fixed.includes("/public/paint-catalog-sync-ui.js")) {
        fixed = fixed.replace("</body>", '<script src="/public/paint-catalog-sync-ui.js?v=20260825-1202"></script>\n</body>');
      }
      if (!fixed.includes("/public/paint-product-order-ui.js")) {
        fixed = fixed.replace("</body>", '<script src="/public/paint-product-order-ui.js?v=20260825-1441"></script>\n</body>');
      }

      // Farbsuche und Rezeptanzeige laufen bewusst aus KRISTINEs lokalem
      // Innovatint-Katalog. Die Mischmaschine muss dafuer nicht dauerhaft wach sein.
      res.set("Content-Language", "de");
      res.type("html").send(fixed);
    });
  });
}

function wrappedExpress(...args) {
  const app = originalExpress(...args);
  const originalUse = app.use.bind(app);
  let registered = false;

  app.use = function patchedUse(...useArgs) {
    const result = originalUse(...useArgs);
    // Das fruehere app.use('/camper', router) ist NICHT der Zeitpunkt
    // zur Anmeldung der Farben-Routen. Der globale express.json()-Parser
    // muss vor den POST-Endpunkten stehen (sonst: "Barcode fehlt").
    const globalJsonReady = useArgs.length === 1 &&
      typeof useArgs[0] === "function" && useArgs[0].name === "jsonParser";
    if (!registered && globalJsonReady) {
      registered = true;
      const opts = {
        dataDir: process.env.DATA_DIR || "/var/data",
        publicDir: path.join(process.cwd(), "public"),
      };
      try {
        registerPaintLiveFix(app, opts);
        registerPaintHtmlHotfix(app, opts.publicDir);
        registerPaintOrderformFix(app, opts);
        registerPaintWallpaperOrder(app, opts);
        registerPaintOrderReview(app, opts);
        registerPaintLgOrderExcel(app, opts);
        registerPaintLgSentOrder(app, opts);
        registerPaintOrderSummaryFix(app, opts);
        registerPaintInventoryExcel(app, opts);

        // Muss vor den alten Routen stehen: Inventur/Lagerbuch ist Master und
        // Altimport/Recovery sind im laufenden Betrieb gesperrt.
        registerPaintRuntimeSafety(app, opts);
        registerPaintInventory(app, opts);
        registerPaintOutflow(app, opts);
        registerPaintReturnStock(app, opts);
        registerPaintSampleLabelHistory(app, opts);
        registerPaintCompareExcel(app, opts);
        registerPaintInventoryInsights(app, opts);
        registerPaintInventoryCounter(app, opts);
        registerPaintStockLedgerApi(app, opts);
        registerPaintMixHistory(app, opts);
        registerPaintLiveBridge(app, opts);

        // Muss vor paint-lab stehen: Mischdaten erst pruefen und Farbsuche danach
        // mit dem autoritativen Bestand aus Inventur/Lagerbuch ueberlagern.
        registerPaintCatalogSync(app, opts);
        registerPaintEanReconcile(app, opts);
        registerPaintColorStockOverlay(app, opts);
        registerPaintLab(app, opts);
        registerPaintCommercial(app, opts);
        console.log("KRISTINE Farben & Lager + LG + Inventur-Master + Abgang + Misch-History + Mischdaten-Vergleich + Farbsuche-Lageroverlay + Bestellpruefung + LG-Excel-Ausgabe + Lagerbuch registriert");
      } catch (error) {
        console.error("KRISTINE Farben/Lager konnte nicht registriert werden:", error?.message || error);
      }
    }
    return result;
  };

  return app;
}

Object.assign(wrappedExpress, originalExpress);
wrappedExpress.application = originalExpress.application;
wrappedExpress.request = originalExpress.request;
wrappedExpress.response = originalExpress.response;
require.cache[expressPath].exports = wrappedExpress;
