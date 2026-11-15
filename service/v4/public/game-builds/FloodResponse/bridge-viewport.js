// The bridge panels reflow in either orientation.
document.documentElement.classList.add("any-orientation");
if (matchMedia("(any-pointer: coarse)").matches) {
    const viewport = document.querySelector('meta[name="viewport"]');
    if (viewport) viewport.content = "width=device-width,initial-scale=1,viewport-fit=contain";
    const style = document.createElement("style");
    style.textContent = "html #hint { top: auto; bottom: 16px; }";
    document.head.append(style);
}
