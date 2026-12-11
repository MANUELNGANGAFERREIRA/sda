/* RotaCarta · Publicidade na página principal (banners + espaços de redes de anúncios) */
"use strict";

(function () {
    let config = null, loadedAt = 0, rotateTimer = null, listener = null, entering = 0;
    const frames = [];

    async function loadConfig() {
        if (config && Date.now() - loadedAt < 60000) return config;
        try {
            const response = await fetch("/api/public/ads", { credentials: "same-origin" });
            config = response.ok ? await response.json() : { enabled: false };
        } catch { config = { enabled: false }; }
        loadedAt = Date.now();
        return config;
    }

    const zone = id => document.getElementById(id);
    const label = text => { const p = document.createElement("p"); p.className = "ad-label"; p.textContent = text; return p; };

    function renderBanners(items, labelText, seconds) {
        const host = zone("ad-banners");
        if (!host) return;
        host.replaceChildren();
        host.classList.add("hidden");
        if (!items.length) return;
        const box = document.createElement("div");
        box.className = "container-xl";
        box.appendChild(label(labelText));
        const carousel = document.createElement("div");
        carousel.className = "ad-carousel";
        items.forEach((item, index) => {
            const link = document.createElement("a");
            link.className = "ad-item" + (index === 0 ? " on" : "");
            link.href = item.href;
            link.target = "_blank";
            link.rel = "sponsored noopener noreferrer";
            link.setAttribute("aria-label", item.alt);
            const picture = document.createElement("picture");
            if (item.mobile && item.desktop) {
                const source = document.createElement("source");
                source.media = "(max-width: 767px)";
                source.srcset = item.mobile;
                picture.appendChild(source);
            }
            const image = document.createElement("img");
            image.src = item.desktop || item.mobile;
            image.alt = item.alt;
            image.decoding = "async";
            if (index > 0) image.loading = "lazy";
            picture.appendChild(image);
            link.appendChild(picture);
            carousel.appendChild(link);
        });
        box.appendChild(carousel);

        if (items.length > 1) {
            const dots = document.createElement("div");
            dots.className = "ad-dots";
            let current = 0;
            const nodes = [...carousel.querySelectorAll(".ad-item")];
            const show = index => {
                const previous = current;
                current = index;
                if (previous !== index) { const out = nodes[previous]; out.classList.add("prev"); setTimeout(() => out.classList.remove("prev"), 700); }   // o anterior só sai quando o novo já o cobriu
                nodes.forEach((node, i) => node.classList.toggle("on", i === index));
                dots.querySelectorAll("button").forEach((node, i) => node.classList.toggle("on", i === index));
            };
            items.forEach((_, index) => {
                const dot = document.createElement("button");
                dot.type = "button";
                dot.setAttribute("aria-label", `Mostrar anúncio ${index + 1}`);
                dot.addEventListener("click", () => show(index));
                dots.appendChild(dot);
            });
            box.appendChild(dots);
            show(0);
            const reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
            if (!reduce) {
                let paused = false;
                carousel.addEventListener("mouseenter", () => { paused = true; });
                carousel.addEventListener("mouseleave", () => { paused = false; });
                carousel.addEventListener("focusin", () => { paused = true; });
                carousel.addEventListener("focusout", () => { paused = false; });
                rotateTimer = setInterval(() => { if (!paused) show((current + 1) % items.length); }, Math.max(3, seconds || 6) * 1000);
            }
        }
        host.appendChild(box);
        host.classList.remove("hidden");
    }

    // Os códigos das redes de anúncios correm num iframe isolado (sandbox): não acedem à página, às contas nem aos dados da RotaCarta.
    function renderSlot(name, labelText) {
        const host = zone(`ad-slot-${name}`);
        if (!host) return;
        host.replaceChildren();
        host.classList.add("hidden");
        const box = document.createElement("div");
        box.className = "container-xl ad-slot-box collapsed";
        box.appendChild(label(labelText));
        const frame = document.createElement("iframe");
        frame.src = `/ads/frame/${name}`;
        frame.title = labelText;
        frame.className = "ad-frame";
        frame.setAttribute("sandbox", "allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms");
        frame.setAttribute("scrolling", "no");
        box.appendChild(frame);
        host.appendChild(box);
        host.classList.add("pending");          // sem espaço em branco até haver anúncio
        host.classList.remove("hidden");
        frames.push({ name, frame, box });
        // se a rede não mostrar nada (ou estiver bloqueada), o espaço fica escondido
        setTimeout(() => { if (!box.dataset.shown) host.classList.add("hidden"); }, 9000);
    }

    function onMessage(event) {
        const data = event.data;
        if (!data || typeof data.sdaAd !== "string" || typeof data.h !== "number") return;
        const entry = frames.find(item => item.frame.contentWindow === event.source && item.name === data.sdaAd);
        if (!entry) return;
        const height = Math.max(0, Math.min(700, Math.round(data.h)));
        const host = zone(`ad-slot-${entry.name}`);
        if (height < 20) { entry.box.classList.add("collapsed"); host.classList.add("pending"); return; }
        entry.frame.style.height = height + "px";
        entry.box.classList.remove("collapsed");
        entry.box.dataset.shown = "1";
        host.classList.remove("pending", "hidden");
    }

    async function enter() {
        const ticket = ++entering;
        const cfg = await loadConfig();
        if (ticket !== entering) return;        // já saiu da página principal
        leaveNow();
        if (!cfg.enabled) return;
        renderBanners(cfg.banners || [], cfg.label || "Publicidade", cfg.rotateSeconds);
        if (cfg.slots?.middle) renderSlot("middle", cfg.label || "Publicidade");
        if (cfg.slots?.bottom) renderSlot("bottom", cfg.label || "Publicidade");
        if (frames.length && !listener) { listener = onMessage; window.addEventListener("message", listener); }
    }

    function leaveNow() {
        clearInterval(rotateTimer); rotateTimer = null;
        frames.length = 0;
        ["ad-banners", "ad-slot-middle", "ad-slot-bottom"].forEach(id => { const host = zone(id); if (host) { host.replaceChildren(); host.classList.add("hidden"); } });
        if (listener) { window.removeEventListener("message", listener); listener = null; }
    }

    // Fora da página principal os anúncios são retirados (os scripts das redes deixam de correr).
    function leave() { entering++; leaveNow(); }

    window.SDA_ADS = { enter, leave };
})();
