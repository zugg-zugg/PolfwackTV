// Falling snow on a canvas over the desktop. Off unless turned on, and never
// for people whose system asks for reduced motion.

export class Snow {
  #canvas;
  #flakes = [];
  #frame = 0;
  #last = 0;

  constructor(canvas) {
    this.#canvas = canvas;
  }

  get running() {
    return this.#frame !== 0;
  }

  start() {
    if (this.running) return;
    this.#canvas.hidden = false;
    this.#resize();
    const count = Math.min(160, Math.round((innerWidth * innerHeight) / 9000));
    this.#flakes = Array.from({ length: count }, () => this.#flake(true));
    addEventListener("resize", this.#resize);
    this.#last = performance.now();
    this.#frame = requestAnimationFrame(this.#tick);
  }

  stop() {
    cancelAnimationFrame(this.#frame);
    this.#frame = 0;
    removeEventListener("resize", this.#resize);
    this.#canvas.hidden = true;
  }

  #resize = () => {
    this.#canvas.width = innerWidth * devicePixelRatio;
    this.#canvas.height = innerHeight * devicePixelRatio;
  };

  #flake(anywhere) {
    const r = 1 + Math.random() * 2.6;
    return {
      x: Math.random() * innerWidth,
      y: anywhere ? Math.random() * innerHeight : -10,
      r,
      speed: 20 + r * 14,
      drift: Math.random() * Math.PI * 2,
    };
  }

  #tick = (now) => {
    const dt = Math.min(0.05, (now - this.#last) / 1000);
    this.#last = now;
    const c = this.#canvas.getContext("2d");
    c.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
    c.clearRect(0, 0, innerWidth, innerHeight);
    c.fillStyle = "rgba(255, 255, 255, 0.9)";
    for (const f of this.#flakes) {
      f.drift += dt;
      f.y += f.speed * dt;
      f.x += Math.sin(f.drift) * 12 * dt;
      if (f.y > innerHeight + 5) Object.assign(f, this.#flake(false));
      c.beginPath();
      c.arc(f.x, f.y, f.r, 0, Math.PI * 2);
      c.fill();
    }
    this.#frame = requestAnimationFrame(this.#tick);
  };
}
