// agent/person.js - finds the person in a picture, so edit_picture can change
// the background. Runs on this computer with Google's MediaPipe (lib/mediapipe).

const WhichAIPerson = (() => {
  let model = null, results = null;
  async function load() {
    if (model) return model;
    const at = (f) => chrome.runtime.getURL("lib/mediapipe/" + f);
    if (!self.SelfieSegmentation) {
      await new Promise((ok, no) => {
        const s = document.createElement("script");
        s.src = at("selfie_segmentation.js");
        s.onload = ok;
        s.onerror = () => no(new Error("the background tool didn't load"));
        document.head.append(s);
      });
    }
    const m = new SelfieSegmentation({ locateFile: at });
    m.setOptions({ modelSelection: 0, selfieMode: false });
    m.onResults((r) => { results = r; });
    await m.initialize();
    return (model = m);
  }

  // Returns { canvas, share }: the person alone on a transparent canvas the
  // size of the picture; how much of the picture they fill (0 to 1); and how
  // much of the cut-out the model was unsure about (high = patchy, often not a person).
  async function cutOut(bmp) {
    const m = await load();
    // The model works at 256x256, so a small copy is enough.
    const k = Math.min(1, 768 / Math.max(bmp.width, bmp.height));
    const w = Math.max(1, Math.round(bmp.width * k)), h = Math.max(1, Math.round(bmp.height * k));
    const small = Object.assign(document.createElement("canvas"), { width: w, height: h });
    small.getContext("2d").drawImage(bmp, 0, 0, w, h);
    m.reset();
    results = null;
    await m.send({ image: small });
    if (!results) throw new Error("no result from the background tool");

    const mc = new OffscreenCanvas(w, h), mg = mc.getContext("2d", { willReadFrequently: true });
    mg.drawImage(results.segmentationMask, 0, 0, w, h);
    const mask = mg.getImageData(0, 0, w, h);
    let sum = 0, unsure = 0;
    for (let i = 3; i < mask.data.length; i += 4) {
      const c = mask.data[i] / 255;
      if (c > 0.15 && c < 0.85) unsure++;
      const t = Math.min(1, Math.max(0, (c - 0.35) / 0.4)); // firmer edge
      const a = t * t * (3 - 2 * t);
      mask.data[i] = a * 255;
      sum += a;
    }
    mg.putImageData(mask, 0, 0);
    const canvas = new OffscreenCanvas(bmp.width, bmp.height), g = canvas.getContext("2d");
    g.drawImage(bmp, 0, 0);
    g.globalCompositeOperation = "destination-in";
    g.imageSmoothingQuality = "high";
    g.drawImage(mc, 0, 0, bmp.width, bmp.height);
    return { canvas, share: sum / (w * h), unsure: unsure / Math.max(1, sum) };
  }
  return { cutOut };
})();
if (typeof self !== "undefined") self.WhichAIPerson = WhichAIPerson;
