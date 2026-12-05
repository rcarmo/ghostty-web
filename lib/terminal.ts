import { WriteQueue } from './write-queue';
import { RowBidiMapper } from './bidi';
/**
 * Terminal - Main terminal emulator class
 *
 * Provides an xterm.js-compatible API wrapping Ghostty's WASM terminal emulator.
 *
 * Usage:
 * ```typescript
 * import { init, Terminal } from 'ghostty-web';
 *
 * await init();
 * const term = new Terminal();
 * term.open(document.getElementById('container'));
 * term.write('Hello, World!\n');
 * term.onData(data => console.log('User typed:', data));
 * ```
 */

import { encodePaste } from './paste';
import { BufferNamespace } from './buffer';
import { EventEmitter } from './event-emitter';
import type { Ghostty, GhosttyCell, GhosttyTerminal, GhosttyTerminalConfig } from './ghostty';
import { getGhostty } from './index';
import { InputHandler, type MouseTrackingConfig } from './input-handler';
import type {
  IBufferNamespace,
  IBufferRange,
  IDisposable,
  IEvent,
  IKeyEvent,
  ITerminalAddon,
  ITerminalCore,
  ITerminalDecoration,
  ITerminalOptions,
  ITheme,
  IUnicodeVersionProvider,
} from './interfaces';
import { LinkDetector } from './link-detector';
import { OSC8LinkProvider } from './providers/osc8-link-provider';
import { UrlRegexProvider } from './providers/url-regex-provider';
import { CanvasRenderer, DEFAULT_SCROLLBAR_WIDTH, DEFAULT_THEME } from './renderer';
import type { ITerminalRenderer } from './renderer-contract';
import { SelectionManager } from './selection-manager';
import type { ILink, ILinkProvider } from './types';
import { WebGLRenderer } from './webgl-renderer';
import { WebGPURenderer } from './webgpu-renderer';

// ============================================================================
// Terminal Class
// ============================================================================

export class Terminal implements ITerminalCore {
  // Public properties (xterm.js compatibility)
  public cols: number;
  public rows: number;
  public element?: HTMLElement;
  public textarea?: HTMLTextAreaElement;

  // Buffer API (xterm.js compatibility)
  public readonly buffer: IBufferNamespace;

  // Unicode API (xterm.js compatibility)
  public readonly unicode: IUnicodeVersionProvider = {
    get activeVersion(): string {
      return '15.1'; // Ghostty supports Unicode 15.1
    },
  };

  // Options (public for xterm.js compatibility)
  public readonly options!: Required<ITerminalOptions>;

  // Components (created on open())
  private ghostty?: Ghostty;
  public wasmTerm?: GhosttyTerminal; // Made public for link providers
  public renderer?: ITerminalRenderer; // Made public for FitAddon
  private inputHandler?: InputHandler;
  private selectionManager?: SelectionManager;
  private canvas?: HTMLCanvasElement;
  private preparedGPU?: WebGPURenderer;
  private preparingGPU = false;
  private bidiMapper?: RowBidiMapper;

  // Link detection system
  private linkDetector?: LinkDetector;
  private currentHoveredLink?: ILink;
  private hoveredHyperlinkId: number = 0;
  private linkHoverRequestId: number = 0;
  private linkClickRequestId: number = 0;
  private mouseMoveThrottleTimeout?: number;
  private pendingMouseMove?: MouseEvent;

  // Event emitters
  private dataEmitter = new EventEmitter<string>();
  private resizeEmitter = new EventEmitter<{ cols: number; rows: number }>();
  private bellEmitter = new EventEmitter<void>();
  private selectionChangeEmitter = new EventEmitter<void>();
  private keyEmitter = new EventEmitter<IKeyEvent>();
  private titleChangeEmitter = new EventEmitter<string>();
  private scrollEmitter = new EventEmitter<number>();
  private renderEmitter = new EventEmitter<{ start: number; end: number }>();
  private cursorMoveEmitter = new EventEmitter<void>();
  private openEmitter = new EventEmitter<void>();
  // Public event accessors (xterm.js compatibility)
  public readonly onData: IEvent<string> = this.dataEmitter.event;
  public readonly onResize: IEvent<{ cols: number; rows: number }> = this.resizeEmitter.event;
  public readonly onBell: IEvent<void> = this.bellEmitter.event;
  public readonly onSelectionChange: IEvent<void> = this.selectionChangeEmitter.event;
  public readonly onKey: IEvent<IKeyEvent> = this.keyEmitter.event;
  public readonly onTitleChange: IEvent<string> = this.titleChangeEmitter.event;
  public readonly onScroll: IEvent<number> = this.scrollEmitter.event;
  public readonly onRender: IEvent<{ start: number; end: number }> = this.renderEmitter.event;
  public readonly onCursorMove: IEvent<void> = this.cursorMoveEmitter.event;
  /** Fired once when the terminal is mounted to the DOM and ready to receive input. */
  public readonly onOpen: IEvent<void> = this.openEmitter.event;

  // Lifecycle state
  private isOpen = false;
  private isDisposed = false;
  private isSuspended = false;
  private animationFrameId?: number;
  private forceNextRender = false;
  private awaitingEcho = false;
  private synchronizedOutputTimer?: number;
  private synchronizedOutputExpired = false;

  // Addons
  private addons: ITerminalAddon[] = [];
  private decorations: ITerminalDecoration[] = [];
  private searchDecorations: ITerminalDecoration[] = [];
  private writeParsedEmitter = new EventEmitter<void>();
  private writeErrorEmitter = new EventEmitter<Error>();
  readonly onWriteError = this.writeErrorEmitter.event;
  private cancelImageAnimation?: () => void;
  private parserQueue = new WriteQueue(
    (data) => this.writeInternal(data),
    (fn) => {
      const view = this.getOwnerWindow();
      if (view) {
        const id = view.setTimeout(fn, 0);
        return () => view.clearTimeout(id);
      }
      const id = setTimeout(fn, 0);
      return () => clearTimeout(id);
    },
    (error) => this.writeErrorEmitter.fire(error)
  );
  readonly onWriteParsed = this.writeParsedEmitter.event;

  // Phase 1: Custom event handlers
  private customKeyEventHandler?: (event: KeyboardEvent) => boolean | undefined;
  private boundBeforeInputHandler?: (event: InputEvent) => void;
  private boundCanvasMouseDownFocusHandler?: (event: MouseEvent) => void;
  private boundCanvasTouchEndFocusHandler?: (event: TouchEvent) => void;
  private boundVisibilityChangeHandler?: () => void;
  private boundPageShowHandler?: () => void;
  private boundContextRestoredHandler?: () => void;
  private boundWindowResizeHandler?: () => void;

  // Phase 1: Title tracking
  private currentTitle: string = '';

  private currentTheme!: Required<ITheme>;

  // Phase 2: Viewport and scrolling state
  public viewportY: number = 0; // Top line of viewport in scrollback buffer (0 = at bottom, can be fractional during smooth scroll)
  private targetViewportY: number = 0; // Target viewport position for smooth scrolling
  private scrollAnimationStartTime?: number;
  private scrollAnimationStartY?: number;
  private scrollAnimationFrame?: number;
  private customWheelEventHandler?: (event: WheelEvent) => boolean;
  private lastCursorY: number = 0; // Track cursor position for onCursorMove

  // Scrollbar interaction state
  private isDraggingScrollbar: boolean = false;
  private scrollbarDragStart: number | null = null;
  private scrollbarDragStartViewportY: number = 0;

  // Scrollbar visibility/auto-hide state
  private scrollbarVisible: boolean = false;
  private scrollbarOpacity: number = 0;
  private scrollbarHideTimeout?: number;
  private readonly SCROLLBAR_HIDE_DELAY_MS = 1500; // Hide after 1.5 seconds
  private readonly SCROLLBAR_FADE_DURATION_MS = 200; // 200ms fade animation
  private readonly isAndroidPlatform: boolean;

  constructor(options: ITerminalOptions = {}) {
    // Use provided Ghostty instance (for test isolation) or get module-level instance
    this.ghostty = options.ghostty ?? getGhostty();
    this.isAndroidPlatform = Terminal.detectAndroidPlatform();

    // Create base options object with all defaults (excluding ghostty)
    const baseOptions = {
      cols: options.cols ?? 80,
      rows: options.rows ?? 24,
      cursorBlink: options.cursorBlink ?? false,
      cursorStyle: options.cursorStyle ?? 'block',
      theme: options.theme ?? {},
      scrollback: options.scrollback ?? 10000,
      fontSize: options.fontSize ?? 15,
      fontFamily: options.fontFamily ?? 'monospace',
      fontWeight: options.fontWeight ?? 400,
      allowTransparency: options.allowTransparency ?? false,
      convertEol: options.convertEol ?? false,
      disableStdin: options.disableStdin ?? false,
      emitTerminalResponses: options.emitTerminalResponses ?? true,
      copyOnSelect: options.copyOnSelect ?? true,
      copyMode: options.copyMode ?? 'clipboard',
      smoothScrollDuration: options.smoothScrollDuration ?? 100, // Default: 100ms smooth scroll
      scrollSensitivity: options.scrollSensitivity ?? 1, // Wheel/trackpad scroll-speed multiplier
      renderer: options.renderer ?? 'canvas',
      bidi: options.bidi ?? false,
      onLinkClick: options.onLinkClick,
    };

    // Wrap in Proxy to intercept runtime changes (xterm.js compatibility)
    (this.options as any) = new Proxy(baseOptions, {
      set: (target: any, prop: string, value: any) => {
        const oldValue = target[prop];
        if (prop === 'bidi' && value && this.isOpen && !(this.renderer instanceof CanvasRenderer))
          throw new Error('BiDi requires reopening with Canvas or WebGPU');
        target[prop] = value;

        // Apply runtime changes if terminal is open
        if (this.isOpen) {
          this.handleOptionChange(prop, value, oldValue);
        }

        return true;
      },
    });

    this.cols = this.options.cols;
    this.rows = this.options.rows;
    if (this.options.bidi) this.bidiMapper = new RowBidiMapper();

    // Initialize accumulated theme (merge user theme with defaults)
    this.currentTheme = { ...DEFAULT_THEME, ...options.theme };

    // Initialize buffer API
    this.buffer = new BufferNamespace(this);
  }

  private static detectAndroidPlatform(): boolean {
    if (typeof navigator === 'undefined') {
      return false;
    }

    const uaData = (
      navigator as Navigator & {
        userAgentData?: { platform?: string; mobile?: boolean };
      }
    ).userAgentData;
    if (uaData?.platform && /android/i.test(uaData.platform)) {
      return true;
    }

    return /android/i.test(navigator.userAgent ?? '');
  }

  // ==========================================================================
  // Option Change Handling (for mutable options)
  // ==========================================================================

  /**
   * Handle runtime option changes (called when options are modified after terminal is open)
   * This enables xterm.js compatibility where options can be changed at runtime
   */
  private handleOptionChange(key: string, newValue: any, oldValue: any): void {
    if (newValue === oldValue) return;

    switch (key) {
      case 'bidi':
        if (this.renderer instanceof CanvasRenderer) {
          this.bidiMapper = newValue ? new RowBidiMapper() : undefined;
          this.renderer.setBidiMapper(this.bidiMapper);
          this.selectionManager?.clearSelection();
          this.requestFullRender();
        }
        break;
      case 'disableStdin':
        // Input handler already checks this.options.disableStdin dynamically
        // No action needed
        break;

      case 'cursorBlink':
      case 'cursorStyle':
        if (this.renderer) {
          this.renderer.setCursorStyle(this.options.cursorStyle);
          this.renderer.setCursorBlink(this.options.cursorBlink);
          this.requestFullRender();
        }
        break;

      case 'theme':
        if (this.renderer && this.wasmTerm) {
          // Merge partial theme with current accumulated theme.
          // Null/undefined/empty resets to defaults.
          const incoming = newValue && typeof newValue === 'object' ? newValue : {};
          const hasProperties = Object.keys(incoming).length > 0;
          this.currentTheme = hasProperties
            ? { ...this.currentTheme, ...incoming }
            : { ...DEFAULT_THEME };

          // Update renderer (selection, cursor, palette colors)
          this.renderer.setTheme(this.currentTheme);

          // Update WASM terminal colors (for cell color re-resolution)
          this.wasmTerm.setColors(this.buildThemeColorsConfig(this.currentTheme));
          this.requestFullRender();
        }
        break;

      case 'fontSize':
        if (this.renderer) {
          this.renderer.setFontSize(this.options.fontSize);
          this.handleFontChange();
        }
        break;

      case 'fontFamily':
        if (this.renderer) {
          this.renderer.setFontFamily(this.options.fontFamily);
          this.handleFontChange();
        }
        break;

      case 'fontWeight':
        if (this.renderer) {
          this.renderer.setFontWeight(this.options.fontWeight ?? 400);
          this.handleFontChange();
        }
        break;

      case 'scrollbarWidth':
        if (this.renderer) {
          this.renderer.setScrollbarWidth(this.options.scrollbarWidth ?? 8);
          this.requestFullRender();
        }
        break;

      case 'allowTransparency':
        if (this.renderer) {
          this.renderer.setAllowTransparency(this.options.allowTransparency);
          this.requestFullRender();
        }
        break;

      case 'cols':
      case 'rows':
        // Redirect to resize method
        this.resize(this.options.cols, this.options.rows);
        break;
    }
  }

  /**
   * Handle font changes (fontSize or fontFamily)
   * Updates canvas size to match new font metrics and forces a full re-render
   */
  remeasureFont(): void {
    if (!this.renderer) return;
    this.renderer.remeasureFont();
    this.handleFontChange();
  }

  private handleFontChange(): void {
    if (!this.renderer || !this.wasmTerm || !this.canvas) return;

    // Clear any active selection since pixel positions have changed
    if (this.selectionManager) {
      this.selectionManager.clearSelection();
    }

    // Resize canvas to match new font metrics. The renderer owns the backing
    // store details (DPR scaling, WebGL viewport, overlays), so do not rewrite
    // canvas.width/height here after resize or high-DPI/WebGL state is lost.
    this.renderer.resize(this.cols, this.rows);

    // Push the new per-cell pixel size into the WASM terminal so size
    // reports / kitty graphics see the updated metrics.
    this.updateWasmPixelSize();

    // Force full re-render with new font
    this.renderFrame(true);
  }

  /**
   * Parse a CSS color string to 0xRRGGBB format.
   * Returns 0 if the color is undefined or invalid.
   */
  private parseColorToHex(color?: string): number {
    if (!color) return 0;

    const parsed = this.parseCssColor(color);
    if (!parsed) return 0;
    return (parsed.r << 16) | (parsed.g << 8) | parsed.b;
  }

  private parseCssColor(color: string): { r: number; g: number; b: number } | null {
    const value = color.trim();

    if (value.startsWith('#')) {
      const hex = value.slice(1);
      const expand = (text: string) =>
        text
          .split('')
          .map((ch) => ch + ch)
          .join('');
      const rgb = hex.length === 3 || hex.length === 4 ? expand(hex.slice(0, 3)) : hex.slice(0, 6);
      if (rgb.length !== 6 || !/^[0-9a-f]{6}$/i.test(rgb)) return null;
      return {
        r: Number.parseInt(rgb.slice(0, 2), 16),
        g: Number.parseInt(rgb.slice(2, 4), 16),
        b: Number.parseInt(rgb.slice(4, 6), 16),
      };
    }

    const rgba = value.match(/^rgba?\(([^)]+)\)$/i);
    if (rgba) {
      const parts = rgba[1]!.split(',').map((part) => part.trim());
      if (parts.length >= 3) {
        return {
          r: this.parseCssColorChannel(parts[0]!),
          g: this.parseCssColorChannel(parts[1]!),
          b: this.parseCssColorChannel(parts[2]!),
        };
      }
    }

    const ownerDocument = this.element?.ownerDocument;
    if (!ownerDocument) return null;
    const canvas = ownerDocument.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#000000';
    ctx.fillStyle = value;
    const normalized = ctx.fillStyle;
    if (typeof normalized !== 'string' || normalized === '#000000') {
      return /^black$/i.test(value) || /^#(?:000|0000|000000|00000000)$/i.test(value)
        ? { r: 0, g: 0, b: 0 }
        : null;
    }
    return this.parseCssColor(normalized);
  }

  private parseCssColorChannel(value: string): number {
    const parsed = value.endsWith('%')
      ? (Number.parseFloat(value) / 100) * 255
      : Number.parseFloat(value);
    if (!Number.isFinite(parsed)) return 0;
    return Math.max(0, Math.min(255, Math.round(parsed)));
  }

  /**
   * Convert terminal options to WASM terminal config.
   */
  private buildWasmConfig(): GhosttyTerminalConfig | undefined {
    const theme = this.options.theme;
    const scrollback = this.options.scrollback;

    // If no theme and default scrollback, use defaults
    if (!theme && scrollback === 10000) {
      return undefined;
    }

    return {
      scrollbackLimit: scrollback,
      fgColor: this.parseColorToHex(theme?.foreground),
      bgColor: this.parseColorToHex(theme?.background),
      cursorColor: this.parseColorToHex(theme?.cursor),
      palette: this.buildThemePalette(theme),
    };
  }

  /**
   * Build a WASM colors config from a fully-resolved theme.
   * Unlike buildWasmConfig(), all color values are valid (no sentinel).
   */
  private buildThemeColorsConfig(theme: Required<ITheme>): GhosttyTerminalConfig {
    return {
      fgColor: this.parseColorToHex(theme.foreground),
      bgColor: this.parseColorToHex(theme.background),
      cursorColor: this.parseColorToHex(theme.cursor),
      palette: this.buildThemePalette(theme),
    };
  }

  private buildThemePalette(theme: ITheme | undefined): number[] {
    return [
      this.parseColorToHex(theme?.black),
      this.parseColorToHex(theme?.red),
      this.parseColorToHex(theme?.green),
      this.parseColorToHex(theme?.yellow),
      this.parseColorToHex(theme?.blue),
      this.parseColorToHex(theme?.magenta),
      this.parseColorToHex(theme?.cyan),
      this.parseColorToHex(theme?.white),
      this.parseColorToHex(theme?.brightBlack),
      this.parseColorToHex(theme?.brightRed),
      this.parseColorToHex(theme?.brightGreen),
      this.parseColorToHex(theme?.brightYellow),
      this.parseColorToHex(theme?.brightBlue),
      this.parseColorToHex(theme?.brightMagenta),
      this.parseColorToHex(theme?.brightCyan),
      this.parseColorToHex(theme?.brightWhite),
    ];
  }

  // ==========================================================================
  // Lifecycle Methods
  // ==========================================================================

  /**
   * Open terminal in a parent element
   *
   * Initializes all components and starts rendering.
   * Requires a pre-loaded Ghostty instance passed to the constructor.
   */
  /** Await optional WebGPU initialization. Existing synchronous open() stays compatible. */
  async openAsync(parent: HTMLElement): Promise<void> {
    if (this.isOpen || this.preparingGPU) throw new Error('Terminal is already open or opening');
    if (this.isDisposed) throw new Error('Terminal has been disposed');
    if (this.options.renderer === 'webgpu') {
      this.preparingGPU = true;
      try {
        this.preparedGPU = await WebGPURenderer.create(
          parent.ownerDocument.createElement('canvas'),
          this.options
        );
      } catch (error) {
        console.warn('WebGPU unavailable; using CanvasRenderer', error);
      } finally {
        this.preparingGPU = false;
      }
      if (this.isDisposed) {
        this.preparedGPU?.dispose();
        this.preparedGPU = undefined;
        throw new Error('Terminal has been disposed');
      }
    }
    this.open(parent);
  }

  private rebindRendererCanvas(oldCanvas: HTMLCanvasElement, newCanvas: HTMLCanvasElement): void {
    if (this.isDisposed || !this.isOpen) return;
    if (this.boundCanvasMouseDownFocusHandler) {
      oldCanvas.removeEventListener('mousedown', this.boundCanvasMouseDownFocusHandler);
      newCanvas.addEventListener('mousedown', this.boundCanvasMouseDownFocusHandler);
    }
    if (this.boundCanvasTouchEndFocusHandler) {
      oldCanvas.removeEventListener('touchend', this.boundCanvasTouchEndFocusHandler);
      newCanvas.addEventListener('touchend', this.boundCanvasTouchEndFocusHandler);
    }
    if (this.boundContextRestoredHandler) {
      for (const name of ['webglcontextrestored', 'contextrestored']) {
        oldCanvas.removeEventListener(name, this.boundContextRestoredHandler);
        newCanvas.addEventListener(name, this.boundContextRestoredHandler);
      }
    }
    this.canvas = newCanvas;
    this.selectionManager?.rebindCanvas(oldCanvas);
    this.requestFullRender();
  }

  open(parent: HTMLElement): void {
    if (this.preparingGPU) throw new Error('Terminal is opening');
    if (this.isOpen) {
      throw new Error('Terminal is already open');
    }
    if (this.isDisposed) {
      throw new Error('Terminal has been disposed');
    }

    this.bidiMapper = this.options.bidi ? new RowBidiMapper() : undefined;
    // Store parent element
    this.element = parent;
    this.isOpen = true;

    try {
      // Make parent focusable if it isn't already
      if (!parent.hasAttribute('tabindex')) {
        parent.setAttribute('tabindex', '0');
      }

      // Mark as contenteditable so browser extensions (Vimium, etc.) recognize
      // this as an input element and don't intercept keyboard events.
      parent.setAttribute('contenteditable', 'true');
      // Prevent actual content editing - we handle input ourselves
      this.boundBeforeInputHandler = (e: InputEvent) => {
        if (e.target === parent) {
          e.preventDefault();
        }
      };
      parent.addEventListener('beforeinput', this.boundBeforeInputHandler);

      // Add accessibility attributes for screen readers and extensions
      parent.setAttribute('role', 'textbox');
      parent.setAttribute('aria-label', 'Terminal input');
      parent.setAttribute('aria-multiline', 'true');

      // Create WASM terminal with current dimensions and config
      const config = this.buildWasmConfig();
      this.wasmTerm = this.ghostty!.createTerminal(this.cols, this.rows, config);

      const ownerDocument = parent.ownerDocument;

      // Create canvas element
      this.canvas = this.preparedGPU?.getCanvas() ?? ownerDocument.createElement('canvas');
      this.canvas.style.display = 'block';
      this.canvas.style.cursor = 'text';

      parent.appendChild(this.canvas);

      // Create hidden textarea for keyboard input (must be inside parent for event bubbling)
      this.textarea = ownerDocument.createElement('textarea');
      this.textarea.setAttribute('autocorrect', 'off');
      this.textarea.setAttribute('autocapitalize', 'off');
      this.textarea.setAttribute('spellcheck', 'false');
      this.textarea.setAttribute('tabindex', '0'); // Allow focus for mobile keyboard
      this.textarea.setAttribute('aria-label', 'Terminal input');
      // Use clip-path to completely hide the textarea and its caret
      this.textarea.style.position = 'absolute';
      this.textarea.style.left = '0';
      this.textarea.style.top = '0';
      this.textarea.style.width = '1px';
      this.textarea.style.height = '1px';
      this.textarea.style.padding = '0';
      this.textarea.style.border = 'none';
      this.textarea.style.margin = '0';
      this.textarea.style.opacity = '0';
      this.textarea.style.clipPath = 'inset(50%)'; // Clip everything including caret
      this.textarea.style.overflow = 'hidden';
      this.textarea.style.whiteSpace = 'nowrap';
      this.textarea.style.resize = 'none';
      parent.appendChild(this.textarea);

      // Focus textarea on interaction - preventDefault before focus
      const textarea = this.textarea;
      this.boundCanvasMouseDownFocusHandler = (ev: MouseEvent) => {
        ev.preventDefault();
        textarea.focus();
      };
      this.boundCanvasTouchEndFocusHandler = (ev: TouchEvent) => {
        ev.preventDefault();
        textarea.focus();
      };
      // Desktop: mousedown
      this.canvas.addEventListener('mousedown', this.boundCanvasMouseDownFocusHandler);
      // Mobile: touchend with preventDefault to suppress iOS caret
      this.canvas.addEventListener('touchend', this.boundCanvasTouchEndFocusHandler);

      // Create renderer (Canvas default; WebGL opt-in with safe fallback)
      const rendererOptions = {
        fontSize: this.options.fontSize,
        fontFamily: this.options.fontFamily,
        fontWeight: this.options.fontWeight,
        cursorStyle: this.options.cursorStyle,
        cursorBlink: this.options.cursorBlink,
        theme: this.options.theme,
        scrollbarWidth: this.options.scrollbarWidth,
        allowTransparency: this.options.allowTransparency,
      };
      if (this.preparedGPU) {
        this.renderer = this.preparedGPU;
        this.preparedGPU = undefined;
        (this.renderer as WebGPURenderer).onCanvasReplacement((oldCanvas, newCanvas) =>
          this.rebindRendererCanvas(oldCanvas, newCanvas)
        );
      } else if (
        !this.options.bidi &&
        this.options.renderer === 'webgl' &&
        WebGLRenderer.canUse(this.canvas)
      ) {
        try {
          this.renderer = new WebGLRenderer(this.canvas, rendererOptions);
        } catch (error) {
          console.warn(
            'WebGL renderer initialization failed; falling back to CanvasRenderer',
            error
          );
          // WebGL construction may have already bound the original canvas to a
          // WebGL context before failing. A canvas cannot later switch to 2D, so
          // replace it before creating the CanvasRenderer fallback.
          const fallbackCanvas = this.canvas.ownerDocument.createElement('canvas');
          fallbackCanvas.style.display = 'block';
          fallbackCanvas.style.cursor = 'text';
          fallbackCanvas.addEventListener('mousedown', this.boundCanvasMouseDownFocusHandler);
          fallbackCanvas.addEventListener('touchend', this.boundCanvasTouchEndFocusHandler);
          this.canvas.replaceWith(fallbackCanvas);
          this.canvas = fallbackCanvas;
          this.renderer = new CanvasRenderer(this.canvas, rendererOptions);
        }
      } else {
        this.renderer = new CanvasRenderer(this.canvas, rendererOptions);
      }

      if (this.renderer instanceof CanvasRenderer) this.renderer.setBidiMapper(this.bidiMapper);
      // Size canvas to terminal dimensions (use renderer.resize for proper DPI scaling)
      this.renderer.resize(this.cols, this.rows);

      // Push initial cell pixel dims into the WASM terminal — needed for
      // size reports and kitty graphics from the very first vt_write.
      this.updateWasmPixelSize();

      // Create mouse tracking configuration
      const wasmTerm = this.wasmTerm;
      const mouseConfig: MouseTrackingConfig = {
        // Terminal.reset() replaces the WASM terminal while InputHandler and
        // this callback object stay alive, so resolve through the owner.
        hasMouseTracking: () => this.wasmTerm?.hasMouseTracking() ?? false,
        hasSgrMouseMode: () => this.wasmTerm?.getMode(1006, false) ?? true, // SGR extended mode
        getCellDimensions: () => ({
          width: this.renderer!.charWidth,
          height: this.renderer!.charHeight,
        }),
        toLogicalColumn: (column, row) => this.visualToLogicalColumn(column, row),
        getCanvasOffset: () => {
          const rect = this.canvas!.getBoundingClientRect();
          return { left: rect.left, top: rect.top };
        },
      };

      // Create input handler
      this.inputHandler = new InputHandler(
        this.ghostty!,
        parent,
        (data: string) => {
          // Check if stdin is disabled
          if (this.options.disableStdin) {
            return;
          }
          // Clear selection when user types
          this.selectionManager?.clearSelection();
          this.awaitingEcho = true;
          // Input handler fires data events
          this.dataEmitter.fire(data);
        },
        () => {
          // Input handler can also fire bell
          this.bellEmitter.fire();
        },
        (keyEvent: IKeyEvent) => {
          // Forward key events
          this.keyEmitter.fire(keyEvent);
        },
        this.customKeyEventHandler,
        (mode: number) => {
          // Query terminal mode state (e.g., mode 1 for application cursor mode)
          return this.wasmTerm?.getMode(mode, false) ?? false;
        },
        () => {
          // Native mode preserves Coder 0.4's browser-owned copy event. The
          // host can serialize canvas selection through a synchronous listener.
          if (this.options.copyMode === 'native') return false;
          return this.copySelection();
        },
        this.textarea,
        mouseConfig
      );

      // Create selection manager (pass textarea for context menu positioning)
      this.selectionManager = new SelectionManager(
        this,
        this.renderer,
        this.wasmTerm,
        this.textarea
      );

      // Connect selection manager to renderer
      this.renderer.setSelectionManager(this.selectionManager);

      // Forward selection change events
      this.selectionManager.onSelectionChange(() => {
        this.selectionChangeEmitter.fire();
        // Selection rows need to repaint with the highlight overlay.
        this.requestRender();
      });

      // Initialize link detection system
      this.linkDetector = new LinkDetector(this);

      // Register link providers
      // OSC8 first (explicit hyperlinks take precedence)
      this.linkDetector.registerProvider(new OSC8LinkProvider(this));
      // URL regex second (fallback for plain text URLs)
      this.linkDetector.registerProvider(new UrlRegexProvider(this));

      // Setup mouse event handling for links and scrollbar
      // Use capture phase to intercept scrollbar clicks before SelectionManager
      parent.addEventListener('mousedown', this.handleMouseDown, { capture: true });
      parent.addEventListener('mousemove', this.handleMouseMove);
      parent.addEventListener('mouseleave', this.handleMouseLeave);
      parent.addEventListener('click', this.handleClick);

      // Setup document-level mouseup for scrollbar drag (so drag works even outside canvas)
      ownerDocument.addEventListener('mouseup', this.handleMouseUp);

      // Setup wheel event handling for scrolling (Phase 2)
      // Use capture phase to ensure we get the event before browser scrolling
      parent.addEventListener('wheel', this.handleWheel, { passive: false, capture: true });

      // Canvas backing stores may be discarded while a page is backgrounded,
      // especially in iOS Home Screen apps. Terminal state remains intact, so
      // repaint it through the public lifecycle rather than requiring every
      // host integration to reach into renderer internals.
      this.boundVisibilityChangeHandler = () => {
        if (ownerDocument.visibilityState === 'visible') this.refresh();
      };
      this.boundPageShowHandler = () => this.refresh();
      this.boundContextRestoredHandler = () => this.refresh();
      ownerDocument.addEventListener('visibilitychange', this.boundVisibilityChangeHandler);
      ownerDocument.defaultView?.addEventListener('pageshow', this.boundPageShowHandler);
      this.boundWindowResizeHandler = () => {
        if (!this.isDisposed && this.isOpen) {
          this.renderer?.remeasureFont();
          this.handleFontChange();
        }
      };
      ownerDocument.defaultView?.addEventListener('resize', this.boundWindowResizeHandler);
      this.canvas.addEventListener('webglcontextrestored', this.boundContextRestoredHandler);
      this.canvas.addEventListener('contextrestored', this.boundContextRestoredHandler);

      // Attach overlay canvas for IME preedit rendering
      this.renderer.attachOverlayTo(parent);

      // Render initial blank screen (force full redraw)
      this.renderFrame(true);

      // Wire the renderer back to the render scheduler so internal
      // state changes (cursor blink) wake the loop on demand.
      this.renderer.setOnRequestRender(() => this.requestRender());

      // Run one synchronous render+cursor-poll to mirror the prior
      // loop's first iteration. Some downstream callers
      // (notably refreshRowMetaCache for isRowWrapped) walk the WASM
      // row iterator immediately after open() and rely on the second
      // update() / clearDirty pair to settle WASM state.
      this.renderTick();

      // Notify listeners that the terminal is mounted and ready for input.
      // Dispose immediately after — onOpen fires exactly once, releasing subscriber closures.
      this.openEmitter.fire();
      this.openEmitter.dispose();

      // Focus input by default, but avoid auto-focusing Android because
      // focusing the hidden textarea on open can immediately summon the
      // software keyboard / IME before the user interacts with the terminal.
      if (!this.isAndroidPlatform) {
        this.focus();
      }
    } catch (error) {
      // Clean up on error
      this.isOpen = false;
      this.cleanupComponents();
      throw new Error(`Failed to open terminal: ${error}`);
    }
  }

  /**
   * Write data to terminal
   */
  write(data: string | Uint8Array, callback?: () => void): void {
    this.assertOpen();

    // Handle convertEol option
    if (this.options.convertEol && typeof data === 'string') {
      data = data.replace(/\n/g, '\r\n');
    }

    this.parserQueue.enqueue(data, callback);
  }

  /**
   * Internal write implementation (extracted from write())
   */
  private writeInternal(data: string | Uint8Array): void {
    if ((typeof data === 'string' ? data.length : data.byteLength) === 0) {
      return;
    }

    // Note: We intentionally do NOT clear selection on write - most modern terminals
    // preserve selection when new data arrives. Selection is cleared by user actions
    // like clicking or typing, not by incoming data.

    // When the user has scrolled up (viewportY !== 0), remember how long the
    // scrollback was before this write so we can keep the viewport pinned to
    // the same content if the write pushes new lines into scrollback.
    const scrollbackBefore = this.viewportY !== 0 ? this.getScrollbackLength() : 0;

    // Write directly to WASM terminal (handles VT parsing internally)
    this.wasmTerm!.write(data);

    // Process any responses generated by the terminal (e.g., DSR cursor position)
    // These need to be sent back to the PTY via onData
    this.processTerminalResponses();

    // Check for bell character (BEL, \x07)
    // WASM doesn't expose bell events, so we detect it in the data stream
    if (typeof data === 'string' && data.includes('\x07')) {
      this.bellEmitter.fire();
    } else if (data instanceof Uint8Array && data.includes(0x07)) {
      this.bellEmitter.fire();
    }

    // Invalidate link cache (content changed)
    this.linkDetector?.invalidateCache();

    // When scrolled up, do NOT snap to the bottom on new output. Instead keep
    // the viewport anchored to the content the user is looking at: as new
    // lines spill into scrollback, advance viewportY by the number added so
    // the same rows stay visible. This lets a user read scrollback while a
    // program keeps producing output.
    if (this.viewportY !== 0) {
      const added = this.getScrollbackLength() - scrollbackBefore;
      if (added > 0) {
        this.viewportY = Math.min(this.getScrollbackLength(), this.viewportY + added);
        this.scrollEmitter.fire(Math.floor(this.viewportY));
      }
    }

    // Check for title changes (OSC 0, 1, 2 sequences)
    // This is a simplified implementation - Ghostty WASM may provide this
    if (typeof data === 'string' && data.includes('\x1b]')) {
      this.checkForTitleChange(data);
    }

    this.writeParsedEmitter.fire();
    this.scheduleImageAnimation();
    if (this.awaitingEcho) {
      // Render echoed user input immediately to minimize perceived latency.
      this.awaitingEcho = false;
      this.renderFrame();
    } else {
      // Wake the event-driven scheduler for ordinary program output.
      this.requestRender();
    }
  }

  /**
   * Write data with newline
   */
  writeln(data: string | Uint8Array, callback?: () => void): void {
    if (typeof data === 'string') {
      this.write(data + '\r\n', callback);
    } else {
      // Append \r\n to Uint8Array
      const newData = new Uint8Array(data.length + 2);
      newData.set(data);
      newData[data.length] = 0x0d; // \r
      newData[data.length + 1] = 0x0a; // \n
      this.write(newData, callback);
    }
  }

  /**
   * Paste text into terminal (triggers bracketed paste if supported)
   */
  paste(data: string): void {
    this.assertOpen();

    // Don't paste if stdin is disabled
    if (this.options.disableStdin) {
      return;
    }

    this.awaitingEcho = true;

    this.dataEmitter.fire(encodePaste(data, this.wasmTerm!.hasBracketedPaste()));
  }

  /**
   * Input data into terminal (as if typed by user)
   *
   * @param data - Data to input
   * @param wasUserInput - If true, triggers onData event (default: false for compat with some apps)
   */
  input(data: string, wasUserInput: boolean = false): void {
    this.assertOpen();

    // Don't input if stdin is disabled
    if (this.options.disableStdin) {
      return;
    }

    if (wasUserInput) {
      this.awaitingEcho = true;
      // Trigger onData event as if user typed it
      this.dataEmitter.fire(data);
    } else {
      // Just write to terminal without triggering onData
      this.write(data);
    }
  }

  /**
   * Resize terminal
   */
  resize(cols: number, rows: number): void {
    this.assertOpen();

    if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols < 1 || rows < 1) {
      throw new RangeError('Terminal dimensions must be positive finite numbers');
    }

    const nextCols = Math.floor(cols);
    const nextRows = Math.floor(rows);

    if (nextCols === this.cols && nextRows === this.rows) {
      return; // No change
    }

    // Cancel render loop before resize to prevent accessing detached TypedArray
    // views while WASM reallocates buffers. We restart it after resize completes.
    // This avoids the background-tab regression of using an isResizing flag
    // cleared via requestAnimationFrame (rAF is throttled/paused in background tabs).
    this.cancelRenderLoop();

    try {
      // Resize WASM terminal first (may reallocate buffers, invalidating TypedArray views).
      // Only update public dimensions after this succeeds so a failed resize does
      // not leave Terminal dimensions out of sync with WASM state.
      this.wasmTerm!.resize(nextCols, nextRows);
      this.cols = nextCols;
      this.rows = nextRows;

      // Resize renderer
      this.renderer!.resize(nextCols, nextRows);

      // Refresh WASM cell pixel dims after the resize. Cell metrics
      // typically don't change on a logical resize, but this handles
      // DPR changes and is cheap (no-ops when values are unchanged).
      this.updateWasmPixelSize();

      // Fire resize event
      this.resizeEmitter.fire({ cols: nextCols, rows: nextRows });

      // Force full render
      this.renderFrame(true);
    } catch (e) {
      console.error('Terminal resize failed:', e);
      return;
    }

    if (!this.isSuspended) {
      this.requestRender();
    }
  }

  /**
   * Clear terminal screen
   */
  clear(): void {
    this.assertOpen();
    // Send ANSI clear screen and cursor home sequences through the same
    // write path as external input so responses, cache invalidation, title/bell
    // handling, auto-scroll, and event-driven render wakeups stay consistent.
    this.writeInternal('\x1b[2J\x1b[H');
  }

  /**
   * Reset terminal state
   */
  reset(): void {
    this.assertOpen();
    this.parserQueue.clear();
    this.cancelImageAnimation?.();
    this.cancelImageAnimation = undefined;

    this.clearSynchronizedOutputWait();

    // Free old WASM terminal and create new one
    if (this.wasmTerm) {
      this.wasmTerm.free();
    }
    const config = this.buildWasmConfig();
    this.wasmTerm = this.ghostty!.createTerminal(this.cols, this.rows, config);
    this.selectionManager?.setWasmTerminal(this.wasmTerm);

    // The fresh WASM terminal starts with zero cell pixel dims, so CSI
    // 14/16/18 t and kitty graphics sizing would silently report zeros
    // until a font/resize event re-pushed them. Reapply now.
    this.updateWasmPixelSize();

    // Clear renderer
    this.renderer!.clear();

    // Reset title
    this.currentTitle = '';

    // The reset replaced all render-state storage; repaint a fresh blank screen
    // instead of waiting for incidental future writes to wake the renderer.
    this.requestFullRender();
  }

  /**
   * Focus terminal input
   */
  focus(): void {
    if (this.isOpen && this.element) {
      // Focus immediately for immediate keyboard/wheel event handling
      this.element.focus();

      // Also schedule a delayed focus as backup to ensure it sticks
      // (some browsers may need this if DOM isn't fully settled)
      this.getOwnerWindow()?.setTimeout(() => {
        this.element?.focus();
      }, 0);
    }
  }

  /**
   * Blur terminal (remove focus)
   */
  blur(): void {
    if (this.isOpen && this.element) {
      this.element.blur();
    }
  }

  /**
   * Suspend rendering. Stops the render loop without destroying terminal state.
   * Writes continue to be processed by the WASM terminal; they will be rendered
   * on the next frame after resume() is called.
   *
   * Also cancels any in-progress smooth-scroll animation — it will resume from
   * its current position when resume() is called.
   *
   * Intended for terminals that are mounted but not visible (e.g. inactive tabs).
   */
  suspend(): void {
    if (this.isSuspended || !this.isOpen) return;
    this.isSuspended = true;
    this.cancelImageAnimation?.();
    this.cancelImageAnimation = undefined;
    this.cancelRenderLoop();
    this.cancelScrollAnimation();
  }

  /**
   * Resume rendering after a suspend() call.
   * Restarts any scroll animation that was in progress when suspended.
   */
  resume(): void {
    if (!this.isSuspended || !this.isOpen) return;
    this.isSuspended = false;
    this.scheduleImageAnimation();
    if (this.scrollAnimationStartTime !== undefined && this.scrollAnimationFrame === undefined) {
      this.animateScroll();
    }
    // A hidden canvas may have lost its backing store even though no terminal
    // rows are dirty. Always repaint the complete viewport when it is revealed.
    this.requestFullRender();
  }

  /**
   * Repaint the complete viewport from retained terminal state.
   *
   * Use this after browser/page lifecycle events where the canvas bitmap may
   * have been discarded without any corresponding terminal-buffer mutation.
   */
  refresh(): void {
    this.assertOpen();
    this.requestFullRender();
  }

  /**
   * Load an addon
   */
  loadAddon(addon: ITerminalAddon): void {
    addon.activate(this);
    this.addons.push(addon);
  }

  // ==========================================================================
  // Selection API (xterm.js compatible)
  // ==========================================================================

  /**
   * Get the selected text as a string
   */
  public getSelection(): string {
    return this.selectionManager?.getSelection() || '';
  }

  /**
   * Check if there's an active selection
   */
  public hasSelection(): boolean {
    return this.selectionManager?.hasSelection() || false;
  }

  /**
   * Clear the current selection
   */
  public clearSelection(): void {
    this.selectionManager?.clearSelection();
  }

  /**
   * Copy the current selection to clipboard
   * @returns true if there was text to copy, false otherwise
   */
  public copySelection(): boolean {
    return this.selectionManager?.copySelection() || false;
  }

  /**
   * Select all text in the terminal
   */
  public selectAll(): void {
    this.selectionManager?.selectAll();
  }

  /**
   * Select text at specific column and row with length
   */
  public select(column: number, row: number, length: number): void {
    this.selectionManager?.select(column, row, length);
  }

  /** Select a rectangle of visible cells; Alt-drag provides the same gesture. */
  selectRectangle(startCol: number, startRow: number, endCol: number, endRow: number): void {
    this.selectionManager?.selectRectangle(startCol, startRow, endCol, endRow);
  }

  /**
   * Select entire lines from start to end
   */
  public selectLines(start: number, end: number): void {
    this.selectionManager?.selectLines(start, end);
  }

  /**
   * Set general-purpose cell decorations in absolute buffer coordinates.
   * The renderer paints these under text and above normal cell backgrounds.
   */
  public setDecorations(decorations: ITerminalDecoration[]): void {
    const sanitized = decorations
      .filter(
        (decoration) =>
          Number.isFinite(decoration.line) &&
          Number.isFinite(decoration.column) &&
          Number.isFinite(decoration.length) &&
          decoration.length > 0
      )
      .map((decoration) => ({
        ...decoration,
        line: Math.floor(decoration.line),
        column: Math.max(0, Math.floor(decoration.column)),
        length: Math.floor(decoration.length),
      }));
    this.decorations = sanitized;
    this.renderer?.setDecorations([...sanitized, ...this.searchDecorations]);
    this.requestRender();
  }

  /** Clear all general-purpose cell decorations. */
  public clearDecorations(): void {
    this.decorations = [];
    this.renderer?.setDecorations(this.searchDecorations);
    this.requestRender();
  }

  /** @internal Separate search highlights from caller-supplied decorations. */
  setSearchDecorations(decorations: ITerminalDecoration[]): void {
    this.searchDecorations = decorations;
    this.renderer?.setDecorations([...this.decorations, ...decorations]);
    this.requestRender();
  }

  /**
   * Get selection position as buffer range
   */
  /**
   * Get the current viewport Y position.
   *
   * This is the number of lines scrolled back from the bottom of the
   * scrollback buffer. It may be fractional during smooth scrolling.
   */
  public getViewportY(): number {
    return this.viewportY;
  }

  public getSelectionPosition(): IBufferRange | undefined {
    return this.selectionManager?.getSelectionPosition();
  }

  // ==========================================================================
  // Phase 1: Custom Event Handlers
  // ==========================================================================

  /**
   * Attach a custom keyboard event handler
   * Returns true to prevent default handling
   */
  public attachCustomKeyEventHandler(
    customKeyEventHandler: (event: KeyboardEvent) => boolean | undefined
  ): void {
    this.customKeyEventHandler = customKeyEventHandler;
    // Update input handler if already created
    if (this.inputHandler) {
      this.inputHandler.setCustomKeyEventHandler(customKeyEventHandler);
    }
  }

  /**
   * Attach a custom wheel event handler (Phase 2)
   * Returns true to prevent default handling
   */
  public attachCustomWheelEventHandler(
    customWheelEventHandler?: (event: WheelEvent) => boolean
  ): void {
    this.customWheelEventHandler = customWheelEventHandler;
  }

  // ==========================================================================
  // Link Detection Methods
  // ==========================================================================

  /**
   * Register a custom link provider
   * Multiple providers can be registered to detect different types of links
   *
   * @example
   * ```typescript
   * term.registerLinkProvider({
   *   provideLinks(y, callback) {
   *     // Detect URLs, file paths, etc.
   *     callback(detectedLinks);
   *   }
   * });
   * ```
   */
  public registerLinkProvider(provider: ILinkProvider): void {
    if (!this.linkDetector) {
      throw new Error('Terminal must be opened before registering link providers');
    }
    this.linkDetector.registerProvider(provider);
  }

  // ==========================================================================
  // Phase 2: Scrolling Methods
  // ==========================================================================

  /**
   * Scroll viewport by a number of lines
   * @param amount Number of lines to scroll (positive = down, negative = up)
   */
  public scrollLines(amount: number): void {
    if (!this.wasmTerm) {
      throw new Error('Terminal not open');
    }
    if (!Number.isFinite(amount) || amount === 0) return;

    const scrollbackLength = this.getScrollbackLength();
    const maxScroll = scrollbackLength;

    // Calculate new viewport position
    // viewportY = 0 means at bottom (no scroll)
    // viewportY > 0 means scrolled up into history
    // amount < 0 (scroll up) should INCREASE viewportY
    // amount > 0 (scroll down) should DECREASE viewportY
    // So we SUBTRACT amount (negative amount becomes positive change)
    const newViewportY = Math.max(0, Math.min(maxScroll, this.viewportY - amount));

    if (newViewportY !== this.viewportY) {
      this.viewportY = newViewportY;
      this.scrollEmitter.fire(this.viewportY);

      // Show scrollbar when scrolling (with auto-hide)
      if (scrollbackLength > 0) {
        this.showScrollbar();
      }

      this.requestRender();
    }
  }

  /** Navigate OSC 133 prompt marks retained by the terminal core. */
  scrollToPrompt(older = true): boolean {
    if (!this.wasmTerm) return false;
    const next = this.wasmTerm.promptViewport(this.viewportY, older ? -1 : 1);
    if (next === null || next === this.viewportY) return false;
    this.viewportY = next;
    this.scrollEmitter.fire(next);
    this.showScrollbar();
    this.requestFullRender();
    return true;
  }

  /**
   * Scroll viewport by a number of pages
   * @param amount Number of pages to scroll (positive = down, negative = up)
   */
  public scrollPages(amount: number): void {
    if (!Number.isFinite(amount) || amount === 0) return;
    this.scrollLines(amount * this.rows);
  }

  /**
   * Scroll viewport to the top of the scrollback buffer
   */
  public scrollToTop(): void {
    const scrollbackLength = this.getScrollbackLength();
    if (scrollbackLength > 0 && this.viewportY !== scrollbackLength) {
      this.viewportY = scrollbackLength;
      this.scrollEmitter.fire(this.viewportY);
      this.showScrollbar();
      this.requestRender();
    }
  }

  /**
   * Scroll viewport to the bottom (current output)
   */
  public scrollToBottom(): void {
    if (this.viewportY !== 0) {
      this.viewportY = 0;
      this.scrollEmitter.fire(this.viewportY);
      // Show scrollbar briefly when scrolling to bottom
      if (this.getScrollbackLength() > 0) {
        this.showScrollbar();
      }
      this.requestRender();
    }
  }

  /**
   * Scroll viewport to a specific line in the buffer
   * @param line Line number (0 = top of scrollback, scrollbackLength = bottom)
   */
  public scrollToLine(line: number): void {
    if (!Number.isFinite(line)) return;
    const scrollbackLength = this.getScrollbackLength();
    const newViewportY = Math.max(0, Math.min(scrollbackLength, line));

    if (newViewportY !== this.viewportY) {
      this.viewportY = newViewportY;
      this.scrollEmitter.fire(this.viewportY);

      // Show scrollbar when scrolling to specific line
      if (scrollbackLength > 0) {
        this.showScrollbar();
      }

      this.requestRender();
    }
  }

  /**
   * Smoothly scroll to a target viewport position
   * @param targetY Target viewport Y position (in lines, can be fractional)
   */
  private smoothScrollTo(targetY: number): void {
    if (!this.wasmTerm || !Number.isFinite(targetY)) return;

    const scrollbackLength = this.getScrollbackLength();
    const maxScroll = scrollbackLength;

    // Clamp target to valid range
    const newTarget = Math.max(0, Math.min(maxScroll, targetY));

    // If smooth scrolling is disabled (duration = 0), jump immediately
    const duration = this.options.smoothScrollDuration ?? 100;
    if (duration === 0) {
      this.viewportY = newTarget;
      this.targetViewportY = newTarget;
      this.scrollEmitter.fire(Math.floor(this.viewportY));

      if (scrollbackLength > 0) {
        this.showScrollbar();
      }
      this.requestRender();
      return;
    }

    // Update target (accumulate if animation running)
    this.targetViewportY = newTarget;

    // If animation is already running, don't restart it
    // Just let it continue toward the updated target
    // This prevents choppy restarts during continuous scrolling
    if (this.scrollAnimationFrame !== undefined) {
      return;
    }

    // Start new animation
    this.scrollAnimationStartTime = Date.now();
    this.scrollAnimationStartY = this.viewportY;
    this.animateScroll();
  }

  /**
   * Animation loop for smooth scrolling
   * Uses asymptotic approach - moves a fraction of remaining distance each frame
   */
  private animateScroll = (): void => {
    if (!this.wasmTerm || this.scrollAnimationStartTime === undefined) {
      return;
    }

    const duration = this.options.smoothScrollDuration ?? 100;

    // Calculate distance to target
    const distance = this.targetViewportY - this.viewportY;
    const absDistance = Math.abs(distance);

    // If very close, snap to target
    if (absDistance < 0.01) {
      this.viewportY = this.targetViewportY;
      this.scrollEmitter.fire(Math.floor(this.viewportY));

      const scrollbackLength = this.getScrollbackLength();
      if (scrollbackLength > 0) {
        this.showScrollbar();
      }

      // Animation complete
      this.scrollAnimationFrame = undefined;
      this.scrollAnimationStartTime = undefined;
      this.scrollAnimationStartY = undefined;
      // Final-position render
      this.requestRender();
      return;
    }

    // Move a fraction of the remaining distance. Clamp very short non-zero
    // durations to a single-frame snap; otherwise sub-frame durations can
    // produce invalid easing ratios or a zero-movement animation.
    const framesForDuration = Math.max(1, (duration / 1000) * 60); // Convert ms to frame count
    const moveRatio = framesForDuration <= 1 ? 1 : Math.min(1, 1 / framesForDuration);
    this.viewportY += distance * moveRatio;

    // Fire scroll event (use floor to convert fractional to integer for API)
    const intViewportY = Math.floor(this.viewportY);
    this.scrollEmitter.fire(intViewportY);

    // Show scrollbar during animation
    const scrollbackLength = this.getScrollbackLength();
    if (scrollbackLength > 0) {
      this.showScrollbar();
    }

    // Each tick mutates viewportY, so the main render path needs to
    // catch up. The animateScroll rAF below only advances the scroll
    // state; rendering is the renderTick's job.
    this.requestRender();

    // Continue animation
    this.scrollAnimationFrame = this.scheduleAnimationFrame(this.animateScroll);
  };

  // ==========================================================================
  // Lifecycle
  // ==========================================================================

  /**
   * Dispose terminal and clean up resources
   */
  dispose(): void {
    if (this.isDisposed) {
      return;
    }

    this.isDisposed = true;
    this.cancelImageAnimation?.();
    this.cancelImageAnimation = undefined;
    this.parserQueue.dispose();
    this.isOpen = false;
    this.isSuspended = false;

    // Stop render loop
    this.cancelRenderLoop();

    // Stop smooth scroll animation
    this.cancelScrollAnimation();

    // Clear mouse move throttle timeout
    if (this.mouseMoveThrottleTimeout !== undefined) {
      const view = this.getOwnerWindow();
      if (view) {
        view.clearTimeout(this.mouseMoveThrottleTimeout);
      } else {
        clearTimeout(this.mouseMoveThrottleTimeout);
      }
      this.mouseMoveThrottleTimeout = undefined;
    }
    this.pendingMouseMove = undefined;
    this.linkHoverRequestId++;
    this.linkClickRequestId++;

    // Dispose addons
    for (const addon of this.addons) {
      addon.dispose();
    }
    this.addons = [];

    // Clean up components
    this.cleanupComponents();

    // Dispose event emitters
    this.writeParsedEmitter.dispose();
    this.writeErrorEmitter.dispose();
    this.dataEmitter.dispose();
    this.resizeEmitter.dispose();
    this.bellEmitter.dispose();
    this.selectionChangeEmitter.dispose();
    this.keyEmitter.dispose();
    this.titleChangeEmitter.dispose();
    this.scrollEmitter.dispose();
    this.renderEmitter.dispose();
    this.cursorMoveEmitter.dispose();
  }

  // ==========================================================================
  // Private Methods
  // ==========================================================================

  /**
   * Push the renderer's per-cell pixel size into the WASM terminal.
   *
   * Called from setup, open(), and resize() — everywhere the renderer
   * may have rebuilt its FontMetrics. Affects in-band size reports
   * (CSI 14/16/18 t) and kitty graphics placement sizing; without it
   * the terminal returns zeros for those queries.
   *
   * GhosttyTerminal.setCellPixelSize short-circuits when the values
   * haven't changed, so this is cheap to call from any of the above.
   */
  private updateWasmPixelSize(): void {
    if (!this.renderer || !this.wasmTerm) return;
    const metrics = this.renderer.getMetrics();
    this.wasmTerm.setCellPixelSize(metrics.width, metrics.height);
  }

  /**
   * Cancel the render loop
   */
  private getOwnerWindow(): Window | undefined {
    return (
      this.element?.ownerDocument.defaultView ?? this.canvas?.ownerDocument.defaultView ?? undefined
    );
  }

  private scheduleAnimationFrame(callback: FrameRequestCallback): number {
    const view = this.getOwnerWindow();
    return view ? view.requestAnimationFrame(callback) : requestAnimationFrame(callback);
  }

  private cancelAnimationFrame(frameId: number): void {
    const view = this.getOwnerWindow();
    if (view) {
      view.cancelAnimationFrame(frameId);
    } else {
      cancelAnimationFrame(frameId);
    }
  }

  private cancelRenderLoop(): void {
    if (this.animationFrameId !== undefined) {
      this.cancelAnimationFrame(this.animationFrameId);
      this.animationFrameId = undefined;
    }
  }

  private cancelScrollAnimation(): void {
    if (this.scrollAnimationFrame !== undefined) {
      this.cancelAnimationFrame(this.scrollAnimationFrame);
      this.scrollAnimationFrame = undefined;
    }
  }

  /**
   * Schedule a single render on the next animation frame. No-op if one
   * is already pending or the terminal is closed/disposed.
   *
   * Replaces the previous perpetual rAF chain, which kept a CPU core
   * hot at ~60Hz even on a static screen because every frame paid for a
   * render() entry/exit and a getCursor() round-trip into WASM. With
   * this design, the terminal goes idle (zero JS work, zero WASM calls)
   * once the last event-driven render is done, until the next event
   * wakes it via requestRender().
   *
   * Wake points are added on every event source that mutates renderable
   * state: writes from the PTY, scrolls, resizes, mouse motion (link
   * hover), selection changes, the cursor-blink interval (via the
   * renderer's onRequestRender callback), and each smooth-scroll tick.
   *
   * Alternative design we considered: leave the rAF chain in place but
   * have it short-circuit when no work is pending and self-cancel after
   * N idle frames, with the same wake points re-arming it. End-state
   * CPU is identical; the difference is purely code shape (a perpetual
   * loop with self-cancel logic vs. ad-hoc rAF scheduling). We picked
   * this shape for simplicity.
   */
  public requestRender(): void {
    if (this.animationFrameId !== undefined) return;
    if (this.isDisposed || !this.isOpen || this.isSuspended) return;
    this.animationFrameId = this.scheduleAnimationFrame(this.renderTick);
  }

  private requestFullRender(): void {
    this.forceNextRender = true;
    this.requestRender();
  }

  private scheduleImageAnimation(): void {
    this.cancelImageAnimation?.();
    this.cancelImageAnimation = undefined;
    if (
      this.isDisposed ||
      this.isSuspended ||
      !this.wasmTerm ||
      (this.wasmTerm.getMode(2026) && !this.synchronizedOutputExpired)
    )
      return;
    const view = this.getOwnerWindow();
    const now = view?.performance.now() ?? performance.now();
    const tick = this.wasmTerm.tickImages(now);
    if (tick.changed) this.requestFullRender();
    if (tick.next === null) return;
    const delay = Math.max(8, Math.min(60000, tick.next - now));
    if (view) {
      const id = view.setTimeout(() => this.scheduleImageAnimation(), delay);
      this.cancelImageAnimation = () => view.clearTimeout(id);
    } else {
      const id = setTimeout(() => this.scheduleImageAnimation(), delay);
      this.cancelImageAnimation = () => clearTimeout(id);
    }
  }

  private clearSynchronizedOutputWait(): void {
    if (this.synchronizedOutputTimer !== undefined) {
      this.getOwnerWindow()?.clearTimeout(this.synchronizedOutputTimer);
      this.synchronizedOutputTimer = undefined;
    }
    this.synchronizedOutputExpired = false;
  }

  /** Parse continuously, but present DEC synchronized output as one frame. */
  private renderFrame(forceAll = false, opacity = this.scrollbarOpacity): boolean {
    this.forceNextRender ||= forceAll;
    if (this.isSuspended || !this.wasmTerm || !this.renderer) return false;
    if (this.wasmTerm.getMode(2026)) {
      if (!this.synchronizedOutputExpired) {
        if (this.synchronizedOutputTimer === undefined) {
          // A crashed producer must not freeze the canvas forever. Do not restart
          // this deadline on each write (a busy producer could otherwise starve it).
          this.synchronizedOutputTimer = this.getOwnerWindow()?.setTimeout(() => {
            this.synchronizedOutputTimer = undefined;
            this.synchronizedOutputExpired = true;
            this.scheduleImageAnimation();
            this.requestFullRender();
          }, 1000);
        }
        return false;
      }
    } else {
      this.clearSynchronizedOutputWait();
    }
    this.renderer.render(this.wasmTerm, this.forceNextRender, this.viewportY, this, opacity);
    this.forceNextRender = false;
    return true;
  }

  private renderTick = (): void => {
    this.animationFrameId = undefined;
    if (this.isDisposed || !this.isOpen) return;

    // Render using WASM's native dirty tracking
    // The render() method:
    // 1. Calls update() once to sync state and check dirty flags
    // 2. Only redraws dirty rows when forceAll=false
    // 3. Always calls clearDirty() at the end
    if (!this.renderFrame(this.forceNextRender)) return;

    // Check for cursor movement (Phase 2: onCursorMove event)
    // Note: getCursor() reads from already-updated render state (from render() above)
    const cursor = this.wasmTerm!.getCursor();
    if (cursor.y !== this.lastCursorY) {
      this.lastCursorY = cursor.y;
      this.cursorMoveEmitter.fire();
    }

    // Note: onRender event is intentionally not fired here to avoid
    // performance issues. Consumers can use requestAnimationFrame if
    // they need frame-by-frame updates.
  };

  /**
   * Get a line from native WASM scrollback buffer
   * Implements IScrollbackProvider
   */
  public getScrollbackLine(offset: number): GhosttyCell[] | null {
    if (!this.wasmTerm) return null;
    return this.wasmTerm.getScrollbackLine(offset);
  }

  /**
   * Get scrollback length from native WASM
   * Implements IScrollbackProvider
   */
  public getScrollbackLength(): number {
    if (!this.wasmTerm) return 0;
    return this.wasmTerm.getScrollbackLength();
  }

  /**
   * Clean up components (called on dispose or error)
   */
  private cleanupComponents(): void {
    this.clearSynchronizedOutputWait();
    const canvas = this.canvas;
    const ownerDocument = this.element?.ownerDocument ?? canvas?.ownerDocument;

    // Dispose selection manager
    if (this.selectionManager) {
      this.selectionManager.dispose();
      this.selectionManager = undefined;
    }

    // Dispose input handler
    if (this.inputHandler) {
      this.inputHandler.dispose();
      this.inputHandler = undefined;
    }

    // Dispose renderer
    if (this.renderer) {
      this.renderer.dispose();
      this.renderer = undefined;
    }

    // Remove canvas from DOM after retaining its reference for listener cleanup.
    if (canvas?.parentNode) {
      canvas.parentNode.removeChild(canvas);
    }

    // Remove textarea from DOM
    if (this.textarea && this.textarea.parentNode) {
      this.textarea.parentNode.removeChild(this.textarea);
      this.textarea = undefined;
    }

    // Remove event listeners
    if (this.element) {
      if (this.boundBeforeInputHandler) {
        this.element.removeEventListener('beforeinput', this.boundBeforeInputHandler);
        this.boundBeforeInputHandler = undefined;
      }
      this.element.removeEventListener('wheel', this.handleWheel, { capture: true });
      this.element.removeEventListener('mousedown', this.handleMouseDown, { capture: true });
      this.element.removeEventListener('mousemove', this.handleMouseMove);
      this.element.removeEventListener('mouseleave', this.handleMouseLeave);
      this.element.removeEventListener('click', this.handleClick);

      // Remove contenteditable and accessibility attributes added in open()
      this.element.removeAttribute('contenteditable');
      this.element.removeAttribute('role');
      this.element.removeAttribute('aria-label');
      this.element.removeAttribute('aria-multiline');
    }

    // Remove document-level listeners
    ownerDocument?.removeEventListener('mouseup', this.handleMouseUp);
    if (this.boundVisibilityChangeHandler) {
      ownerDocument?.removeEventListener('visibilitychange', this.boundVisibilityChangeHandler);
      this.boundVisibilityChangeHandler = undefined;
    }
    if (this.boundWindowResizeHandler) {
      ownerDocument?.defaultView?.removeEventListener('resize', this.boundWindowResizeHandler);
      this.boundWindowResizeHandler = undefined;
    }
    if (this.boundPageShowHandler) {
      ownerDocument?.defaultView?.removeEventListener('pageshow', this.boundPageShowHandler);
      this.boundPageShowHandler = undefined;
    }

    if (canvas) {
      if (this.boundContextRestoredHandler) {
        canvas.removeEventListener('webglcontextrestored', this.boundContextRestoredHandler);
        canvas.removeEventListener('contextrestored', this.boundContextRestoredHandler);
      }
      if (this.boundCanvasMouseDownFocusHandler) {
        canvas.removeEventListener('mousedown', this.boundCanvasMouseDownFocusHandler);
      }
      if (this.boundCanvasTouchEndFocusHandler) {
        canvas.removeEventListener('touchend', this.boundCanvasTouchEndFocusHandler);
      }
    }
    this.boundCanvasMouseDownFocusHandler = undefined;
    this.boundCanvasTouchEndFocusHandler = undefined;
    this.boundContextRestoredHandler = undefined;

    // Clean up scrollbar timers
    if (this.scrollbarHideTimeout !== undefined) {
      const view = this.getOwnerWindow();
      if (view) {
        view.clearTimeout(this.scrollbarHideTimeout);
      } else {
        clearTimeout(this.scrollbarHideTimeout);
      }
      this.scrollbarHideTimeout = undefined;
    }

    // Dispose link detector
    if (this.linkDetector) {
      this.linkDetector.dispose();
      this.linkDetector = undefined;
    }

    // Free WASM terminal
    if (this.wasmTerm) {
      this.wasmTerm.free();
      this.wasmTerm = undefined;
    }

    // Clear references
    this.ghostty = undefined;
    this.element = undefined;
    this.canvas = undefined;
    this.textarea = undefined;
  }

  /**
   * Assert terminal is open (throw if not)
   */
  private assertOpen(): void {
    if (this.isDisposed) {
      throw new Error('Terminal has been disposed');
    }
    if (!this.isOpen) {
      throw new Error('Terminal must be opened before use. Call terminal.open(parent) first.');
    }
  }

  /**
   * Handle mouse move for link hover detection and scrollbar dragging
   * Throttled to avoid blocking scroll events (except when dragging scrollbar)
   */
  private handleMouseMove = (e: MouseEvent): void => {
    if (!this.canvas || !this.renderer || !this.wasmTerm) return;

    // If dragging scrollbar, handle immediately without throttling
    if (this.isDraggingScrollbar) {
      this.processScrollbarDrag(e);
      return;
    }

    if (!this.linkDetector) return;

    // Throttle to ~60fps (16ms) to avoid blocking scroll/other events
    if (this.mouseMoveThrottleTimeout !== undefined) {
      this.pendingMouseMove = e;
      return;
    }

    this.processMouseMove(e);

    const view = this.getOwnerWindow();
    if (!view) return;
    this.mouseMoveThrottleTimeout = view.setTimeout(() => {
      this.mouseMoveThrottleTimeout = undefined;
      if (this.pendingMouseMove) {
        const pending = this.pendingMouseMove;
        this.pendingMouseMove = undefined;
        this.processMouseMove(pending);
      }
    }, 16);
  };

  /**
   * Process mouse move for link detection (internal, called by throttled handler)
   */
  /** Row in absolute logical buffer coordinates; never mutates core storage. */
  public getLogicalLine(absoluteRow: number): GhosttyCell[] | null {
    if (!this.wasmTerm || absoluteRow < 0) return null;
    const history = this.wasmTerm.getScrollbackLength();
    return absoluteRow < history
      ? this.wasmTerm.getScrollbackLine(absoluteRow)
      : this.wasmTerm.getLine(absoluteRow - history);
  }

  public visualToLogicalColumn(column: number, viewportRow: number): number {
    if (!this.bidiMapper || !this.wasmTerm) return column;
    const absolute =
      this.wasmTerm.getScrollbackLength() - Math.floor(this.getViewportY()) + viewportRow;
    const line = this.getLogicalLine(absolute);
    return line ? (this.bidiMapper.getMap(line).visualToLogical[column] ?? column) : column;
  }

  public getVisualCursor(): { x: number; y: number } {
    const cursor = this.wasmTerm?.getCursor() ?? { x: 0, y: 0 };
    const line = this.wasmTerm?.getLine(cursor.y);
    return {
      x:
        this.bidiMapper && line
          ? (this.bidiMapper.getMap(line).logicalToVisual[cursor.x] ?? cursor.x)
          : cursor.x,
      y: cursor.y,
    };
  }

  /** Rectangles are visual boxes; copy their cells in logical order per row. */
  public getBidiRectangleText(
    startRow: number,
    endRow: number,
    startCol: number,
    endCol: number
  ): string {
    if (!this.wasmTerm || !this.bidiMapper) return '';
    const history = this.wasmTerm.getScrollbackLength(),
      rows: string[] = [];
    for (let row = startRow; row <= endRow; row++) {
      const line = this.getLogicalLine(row);
      if (!line) continue;
      const map = this.bidiMapper.getMap(line);
      const columns = new Set<number>();
      for (let visual = startCol; visual <= endCol; visual++) {
        const logical = map.visualToLogical[visual];
        if (logical === undefined) continue;
        columns.add(line[logical]?.width === 0 && logical > 0 ? logical - 1 : logical);
      }
      rows.push(
        [...columns]
          .sort((a, b) => a - b)
          .map((col) => {
            if (!line[col] || line[col].width === 0) return '';
            const grapheme =
              row < history
                ? this.wasmTerm!.getScrollbackGrapheme(row, col)
                : this.wasmTerm!.getGrapheme(row - history, col);
            return grapheme?.length
              ? String.fromCodePoint(...grapheme)
              : String.fromCodePoint(line[col].codepoint || 32);
          })
          .join('')
      );
    }
    return rows.join('\n');
  }

  private processMouseMove(e: MouseEvent): void {
    if (!this.canvas || !this.renderer || !this.linkDetector || !this.wasmTerm) return;

    // Convert mouse coordinates to terminal cell position
    const rect = this.canvas.getBoundingClientRect();
    const visualX = Math.floor((e.clientX - rect.left) / this.renderer.charWidth);
    const y = Math.floor((e.clientY - rect.top) / this.renderer.charHeight);
    const x = this.visualToLogicalColumn(visualX, y);

    // Get hyperlink_id directly from the cell at this position
    // Must account for viewportY (scrollback position)
    const viewportRow = y; // Row in the viewport (0 to rows-1)
    let hyperlinkId = 0;

    // When scrolled, fetch from scrollback or screen based on position
    // NOTE: viewportY may be fractional during smooth scrolling. The renderer
    // uses Math.floor(viewportY) when mapping viewport rows to scrollback vs
    // screen; we mirror that logic here so link hit-testing matches what the
    // user sees on screen.
    let line: GhosttyCell[] | null = null;
    const rawViewportY = this.getViewportY();
    const viewportY = Math.max(0, Math.floor(rawViewportY));
    if (viewportY > 0) {
      const scrollbackLength = this.wasmTerm.getScrollbackLength();
      if (viewportRow < viewportY) {
        // Mouse is over scrollback content
        const scrollbackOffset = scrollbackLength - viewportY + viewportRow;
        line = this.wasmTerm.getScrollbackLine(scrollbackOffset);
      } else {
        // Mouse is over screen content (bottom part of viewport)
        const screenRow = viewportRow - viewportY;
        line = this.wasmTerm.getLine(screenRow);
      }
    } else {
      // At bottom - just use screen buffer
      line = this.wasmTerm.getLine(viewportRow);
    }

    if (line && x >= 0 && x < line.length) {
      hyperlinkId = line[x].hyperlink_id;
    }

    // Update renderer for underline rendering.
    if (hyperlinkId !== this.hoveredHyperlinkId) {
      this.hoveredHyperlinkId = hyperlinkId;
      this.renderer.setHoveredHyperlinkId(hyperlinkId);
      this.requestRender();
    }

    // Check if there's a link at this position (for click handling and cursor)
    // Buffer API expects absolute buffer coordinates (including scrollback)
    // When scrolled, we need to adjust the buffer row based on viewportY
    const scrollbackLength = this.wasmTerm.getScrollbackLength();
    let bufferRow: number;

    // Use floored viewportY for buffer mapping (must match renderer & selection)
    const rawViewportYForBuffer = this.getViewportY();
    const viewportYForBuffer = Math.max(0, Math.floor(rawViewportYForBuffer));

    if (viewportYForBuffer > 0) {
      // When scrolled, the buffer row depends on where in the viewport we are
      if (viewportRow < viewportYForBuffer) {
        // Mouse is over scrollback content
        bufferRow = scrollbackLength - viewportYForBuffer + viewportRow;
      } else {
        // Mouse is over screen content (bottom part of viewport)
        const screenRow = viewportRow - viewportYForBuffer;
        bufferRow = scrollbackLength + screenRow;
      }
    } else {
      // At bottom - buffer row is scrollback + screen row
      bufferRow = scrollbackLength + viewportRow;
    }

    // Make async call non-blocking - don't await. Track a request id so
    // slower older lookups cannot overwrite newer hover state or mutate a
    // disposed terminal.
    const requestId = ++this.linkHoverRequestId;
    this.linkDetector
      .getLinkAt(x, bufferRow)
      .then((link) => {
        if (requestId !== this.linkHoverRequestId || this.isDisposed || !this.isOpen) return;

        // Update hover state for cursor changes and click handling
        if (link !== this.currentHoveredLink) {
          // Notify old link we're leaving
          this.currentHoveredLink?.hover?.(false);

          // Update current link
          this.currentHoveredLink = link;

          // Notify new link we're entering
          link?.hover?.(true);

          // Update cursor style on both container and canvas
          const cursorStyle = link ? 'pointer' : 'text';
          if (this.element) {
            this.element.style.cursor = cursorStyle;
          }
          if (this.canvas) {
            this.canvas.style.cursor = cursorStyle;
          }

          // Update renderer for underline (for regex URLs without hyperlink_id)
          if (this.renderer) {
            if (link) {
              // Convert buffer coordinates to viewport coordinates
              const scrollbackLength = this.wasmTerm?.getScrollbackLength() || 0;

              // Calculate viewport Y for start and end positions
              // Use floored viewportY so overlay rows match renderer & selection
              const rawViewportYForLinks = this.getViewportY();
              const viewportYForLinks = Math.max(0, Math.floor(rawViewportYForLinks));
              const startViewportY = link.range.start.y - scrollbackLength + viewportYForLinks;
              const endViewportY = link.range.end.y - scrollbackLength + viewportYForLinks;

              // Only show underline if link is visible in viewport
              if (startViewportY < this.rows && endViewportY >= 0) {
                this.renderer.setHoveredLinkRange({
                  startX: link.range.start.x,
                  startY: Math.max(0, startViewportY),
                  endX: link.range.end.x,
                  endY: Math.min(this.rows - 1, endViewportY),
                });
              } else {
                this.renderer.setHoveredLinkRange(null);
              }
            } else {
              this.renderer.setHoveredLinkRange(null);
            }
            this.requestRender();
          }
        }
      })
      .catch((err) => {
        if (requestId !== this.linkHoverRequestId || this.isDisposed) return;
        console.warn('Link detection error:', err);
      });
  }

  /**
   * Handle mouse leave to clear link hover
   */
  private handleMouseLeave = (): void => {
    this.linkHoverRequestId++;

    // Clear hyperlink underline
    if (this.renderer && this.wasmTerm) {
      if (this.hoveredHyperlinkId > 0) {
        this.hoveredHyperlinkId = 0;
        this.renderer.setHoveredHyperlinkId(0);
      }
      // Clear regex link underline
      this.renderer.setHoveredLinkRange(null);
      this.requestRender();
    }

    if (this.currentHoveredLink) {
      // Notify link we're leaving
      this.currentHoveredLink.hover?.(false);

      // Clear hovered link
      this.currentHoveredLink = undefined;

      // Reset cursor
      if (this.element) {
        this.element.style.cursor = 'text';
        if (this.canvas) {
          this.canvas.style.cursor = 'text';
        }
      }
    }
  };

  /**
   * Handle mouse click for link activation
   */
  private handleClick = async (e: MouseEvent): Promise<void> => {
    // For more reliable clicking, detect the link at click time
    // rather than relying on cached hover state (avoids async races)
    if (!this.canvas || !this.renderer || !this.linkDetector || !this.wasmTerm) return;

    // Get click position
    const rect = this.canvas.getBoundingClientRect();
    const visualX = Math.floor((e.clientX - rect.left) / this.renderer.charWidth);
    const y = Math.floor((e.clientY - rect.top) / this.renderer.charHeight);
    const x = this.visualToLogicalColumn(visualX, y);

    // Calculate buffer row (same logic as processMouseMove)
    const viewportRow = y;
    const scrollbackLength = this.wasmTerm.getScrollbackLength();
    let bufferRow: number;

    // Use floored viewportY for buffer mapping (must match renderer & selection)
    const rawViewportYForClick = this.getViewportY();
    const viewportYForClick = Math.max(0, Math.floor(rawViewportYForClick));

    if (viewportYForClick > 0) {
      if (viewportRow < viewportYForClick) {
        bufferRow = scrollbackLength - viewportYForClick + viewportRow;
      } else {
        const screenRow = viewportRow - viewportYForClick;
        bufferRow = scrollbackLength + screenRow;
      }
    } else {
      bufferRow = scrollbackLength + viewportRow;
    }

    // Get the link at this position. Guard the async result so a disposed
    // terminal or a newer click cannot activate an old lookup.
    const requestId = ++this.linkClickRequestId;
    // Firefox can block window.open after an await, even for a cached URL.
    // Built-in OSC 8 and URL providers are synchronous; keep their activation
    // in the native click task. Custom async providers retain the guarded path.
    const link =
      this.linkDetector.getLinkAtSync(x, bufferRow) ??
      (await this.linkDetector.getLinkAt(x, bufferRow));
    if (requestId !== this.linkClickRequestId || this.isDisposed || !this.isOpen) return;

    if (link) {
      const handled = this.options.onLinkClick?.(link.text, e) ?? false;
      if (!handled) {
        link.activate(e);
      }

      // Prevent default action if modifier key held or custom handler consumed it.
      if (handled || e.ctrlKey || e.metaKey) {
        e.preventDefault();
      }
    }
  };

  /**
   * Handle wheel events for scrolling (Phase 2)
   */
  private handleWheel = (e: WheelEvent): void => {
    // Always prevent default browser scrolling
    e.preventDefault();
    e.stopPropagation();

    // Allow custom handler to override
    if (this.customWheelEventHandler && this.customWheelEventHandler(e)) {
      return;
    }

    // When mouse tracking is active, the application wants to receive mouse
    // wheel events with coordinates so it can determine which pane/zone the
    // cursor is over (critical for TUIs with multiple scroll regions like
    // tmux, vim splits, etc.).  Delegate to the InputHandler which sends
    // proper SGR/X10 mouse sequences with the cell position.
    if (this.wasmTerm?.hasMouseTracking()) {
      // InputHandler.handleWheel is registered on the same container but in
      // the bubbling phase.  Since we already called stopPropagation() above
      // (to prevent the browser from scrolling the page), we need to forward
      // the event explicitly.
      this.inputHandler?.handleWheelEvent(e);
      return;
    }

    // Check if in alternate screen mode (vim, less, htop, etc.)
    const isAltScreen = this.wasmTerm?.isAlternateScreen() ?? false;

    if (isAltScreen) {
      // Alternate screen: send arrow keys to the application
      // Applications like vim handle scrolling internally
      // Standard: ~3 arrow presses per wheel "click"
      const direction = e.deltaY > 0 ? 'down' : 'up';
      const count = Math.min(Math.abs(Math.round(e.deltaY / 33)), 5); // Cap at 5

      for (let i = 0; i < count; i++) {
        if (direction === 'up') {
          this.dataEmitter.fire('\x1B[A'); // Up arrow
        } else {
          this.dataEmitter.fire('\x1B[B'); // Down arrow
        }
      }
    } else {
      // Normal screen: scroll viewport through history with smooth scrolling
      // Handle different deltaMode values for better trackpad/mouse support
      let deltaLines: number;

      if (e.deltaMode === WheelEvent.DOM_DELTA_PIXEL) {
        // Pixel mode (trackpads): convert pixels to lines
        // Use actual line height from renderer for accurate conversion
        const lineHeight = this.renderer?.getMetrics()?.height ?? 20;
        deltaLines = e.deltaY / lineHeight;
      } else if (e.deltaMode === WheelEvent.DOM_DELTA_LINE) {
        // Line mode (some mice): use directly
        deltaLines = e.deltaY;
      } else if (e.deltaMode === WheelEvent.DOM_DELTA_PAGE) {
        // Page mode (rare): convert pages to lines
        deltaLines = e.deltaY * this.rows;
      } else {
        // Fallback: assume pixel mode with legacy divisor
        deltaLines = e.deltaY / 33;
      }

      // Apply the configured scroll-speed multiplier (default 1).
      deltaLines *= this.options.scrollSensitivity ?? 1;

      // Use smooth scrolling for any amount (no rounding needed)
      if (deltaLines !== 0) {
        // Calculate target position
        // deltaY > 0 = scroll down (decrease viewportY)
        // deltaY < 0 = scroll up (increase viewportY)
        const targetY = this.viewportY - deltaLines;
        this.smoothScrollTo(targetY);
      }
    }
  };

  /**
   * Handle mouse down for scrollbar interaction
   */
  private handleMouseDown = (e: MouseEvent): void => {
    if (!this.canvas || !this.renderer || !this.wasmTerm) return;

    const scrollbarWidth = this.options.scrollbarWidth ?? DEFAULT_SCROLLBAR_WIDTH;
    if (scrollbarWidth === 0) return;

    const scrollbackLength = this.wasmTerm.getScrollbackLength();
    if (scrollbackLength === 0) return; // No scrollbar if no scrollback

    const rect = this.canvas.getBoundingClientRect();
    const mouseX = e.clientX - rect.left;
    const mouseY = e.clientY - rect.top;

    // Calculate scrollbar dimensions (match renderer's logic)
    // Use rect dimensions which are already in CSS pixels
    const canvasWidth = rect.width;
    const canvasHeight = rect.height;
    const scrollbarX = canvasWidth - scrollbarWidth - 4;
    const scrollbarPadding = 4;

    // Check if click is in scrollbar area
    if (mouseX >= scrollbarX && mouseX <= scrollbarX + scrollbarWidth) {
      // Prevent default and stop propagation to prevent text selection
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation(); // Stop SelectionManager from seeing this event

      // Calculate scrollbar thumb position and size
      const scrollbarTrackHeight = canvasHeight - scrollbarPadding * 2;
      const visibleRows = this.rows;
      const totalLines = scrollbackLength + visibleRows;
      const thumbHeight = Math.max(20, (visibleRows / totalLines) * scrollbarTrackHeight);
      const scrollPosition = this.viewportY / scrollbackLength;
      const thumbY = scrollbarPadding + (scrollbarTrackHeight - thumbHeight) * (1 - scrollPosition);

      // Check if click is on thumb
      if (mouseY >= thumbY && mouseY <= thumbY + thumbHeight) {
        // Start dragging thumb
        this.isDraggingScrollbar = true;
        this.scrollbarDragStart = mouseY;
        this.scrollbarDragStartViewportY = this.viewportY;

        // Prevent text selection during drag
        if (this.canvas) {
          this.canvas.style.userSelect = 'none';
          this.canvas.style.webkitUserSelect = 'none';
        }
      } else {
        // Click on track - jump to position
        const relativeY = mouseY - scrollbarPadding;
        const scrollFraction = 1 - relativeY / scrollbarTrackHeight; // Inverted: top = 1, bottom = 0
        const targetViewportY = Math.round(scrollFraction * scrollbackLength);
        this.scrollToLine(Math.max(0, Math.min(scrollbackLength, targetViewportY)));
      }
    }
  };

  /**
   * Handle mouse up for scrollbar drag
   */
  private handleMouseUp = (): void => {
    if (this.isDraggingScrollbar) {
      this.isDraggingScrollbar = false;
      this.scrollbarDragStart = null;

      // Restore text selection
      if (this.canvas) {
        this.canvas.style.userSelect = '';
        this.canvas.style.webkitUserSelect = '';
      }

      // Schedule auto-hide after drag ends
      if (this.scrollbarVisible && this.getScrollbackLength() > 0) {
        this.showScrollbar(); // Reset the hide timer
      }
    }
  };

  /**
   * Process scrollbar drag movement
   */
  private processScrollbarDrag(e: MouseEvent): void {
    if (!this.canvas || !this.renderer || !this.wasmTerm || this.scrollbarDragStart === null)
      return;

    const scrollbackLength = this.wasmTerm.getScrollbackLength();
    if (scrollbackLength === 0) return;

    const rect = this.canvas.getBoundingClientRect();
    const mouseY = e.clientY - rect.top;

    // Calculate how much the mouse moved
    const deltaY = mouseY - this.scrollbarDragStart;

    // Convert mouse delta to viewport delta
    // Use rect height which is already in CSS pixels
    const canvasHeight = rect.height;
    const scrollbarPadding = 4;
    const scrollbarTrackHeight = canvasHeight - scrollbarPadding * 2;
    const visibleRows = this.rows;
    const totalLines = scrollbackLength + visibleRows;
    const thumbHeight = Math.max(20, (visibleRows / totalLines) * scrollbarTrackHeight);

    // Calculate scroll fraction from thumb movement
    // Note: thumb moves in opposite direction to viewport (thumb down = scroll down = viewportY decreases)
    const scrollFraction = -deltaY / (scrollbarTrackHeight - thumbHeight);
    const viewportDelta = Math.round(scrollFraction * scrollbackLength);

    const newViewportY = this.scrollbarDragStartViewportY + viewportDelta;
    this.scrollToLine(Math.max(0, Math.min(scrollbackLength, newViewportY)));
  }

  /**
   * Show scrollbar with fade-in and schedule auto-hide
   */
  private showScrollbar(): void {
    // Clear any existing hide timeout
    if (this.scrollbarHideTimeout !== undefined) {
      const view = this.getOwnerWindow();
      if (view) {
        view.clearTimeout(this.scrollbarHideTimeout);
      } else {
        clearTimeout(this.scrollbarHideTimeout);
      }
      this.scrollbarHideTimeout = undefined;
    }

    // If not visible, start fade-in
    if (!this.scrollbarVisible) {
      this.scrollbarVisible = true;
      this.scrollbarOpacity = 0;
      this.fadeInScrollbar();
    } else {
      // Already visible, just ensure it's fully opaque
      this.scrollbarOpacity = 1;
    }

    // Schedule auto-hide (unless dragging)
    if (!this.isDraggingScrollbar) {
      const view = this.getOwnerWindow();
      if (view) {
        this.scrollbarHideTimeout = view.setTimeout(() => {
          this.hideScrollbar();
        }, this.SCROLLBAR_HIDE_DELAY_MS);
      }
    }
  }

  /**
   * Hide scrollbar with fade-out
   */
  private hideScrollbar(): void {
    if (this.scrollbarHideTimeout !== undefined) {
      const view = this.getOwnerWindow();
      if (view) {
        view.clearTimeout(this.scrollbarHideTimeout);
      } else {
        clearTimeout(this.scrollbarHideTimeout);
      }
      this.scrollbarHideTimeout = undefined;
    }

    if (this.scrollbarVisible) {
      this.fadeOutScrollbar();
    }
  }

  /**
   * Fade in scrollbar
   */
  private fadeInScrollbar(): void {
    const startTime = Date.now();
    const animate = () => {
      const elapsed = Date.now() - startTime;
      const progress = Math.min(elapsed / this.SCROLLBAR_FADE_DURATION_MS, 1);
      this.scrollbarOpacity = progress;

      // Trigger render to show updated opacity
      this.renderFrame();

      if (progress < 1) {
        requestAnimationFrame(animate);
      }
    };
    animate();
  }

  /**
   * Fade out scrollbar
   */
  private fadeOutScrollbar(): void {
    const startTime = Date.now();
    const startOpacity = this.scrollbarOpacity;
    const animate = () => {
      const elapsed = Date.now() - startTime;
      const progress = Math.min(elapsed / this.SCROLLBAR_FADE_DURATION_MS, 1);
      this.scrollbarOpacity = startOpacity * (1 - progress);

      // Trigger render to show updated opacity
      this.renderFrame();

      if (progress < 1) {
        requestAnimationFrame(animate);
      } else {
        this.scrollbarVisible = false;
        this.scrollbarOpacity = 0;
        // Final render to clear scrollbar completely
        if (this.renderer && this.wasmTerm) {
          this.renderFrame(false, 0);
        }
      }
    };
    animate();
  }

  /**
   * Process any pending terminal responses and emit them via onData.
   *
   * This handles escape sequences that require the terminal to send a response
   * back to the PTY, such as:
   * - DSR 6 (cursor position): Shell sends \x1b[6n, terminal responds with \x1b[row;colR
   * - DSR 5 (operating status): Shell sends \x1b[5n, terminal responds with \x1b[0n
   *
   * Without this, shells like nushell that rely on cursor position queries
   * will hang waiting for a response that never comes.
   *
   * Note: We loop to read all pending responses, not just one. This is important
   * when multiple queries are processed in a single write() call (e.g., when
   * buffered data is written all at once during terminal initialization).
   */
  public processTerminalResponses(): void {
    if (!this.wasmTerm) return;
    if (!this.options.emitTerminalResponses) {
      this.wasmTerm.discardResponses();
      return;
    }

    // Read all pending responses from the WASM terminal
    // Multiple responses can be queued if a single write() contained multiple queries
    while (true) {
      const response = this.wasmTerm.readResponse();
      if (response === null) break;
      // Send response back to the PTY via onData
      // This is the same path as user keyboard input
      this.dataEmitter.fire(response);
    }
  }

  /**
   * Check for title changes in written data (OSC sequences)
   * Simplified implementation - looks for OSC 0, 1, 2
   */
  private checkForTitleChange(data: string): void {
    // OSC sequences: ESC ] Ps ; Pt BEL or ESC ] Ps ; Pt ST
    // OSC 0 = icon + title, OSC 1 = icon, OSC 2 = title
    const oscRegex = /\x1b\]([012]);([^\x07\x1b]*?)(?:\x07|\x1b\\)/g;
    let match: RegExpExecArray | null = null;

    // biome-ignore lint/suspicious/noAssignInExpressions: Standard regex pattern
    while ((match = oscRegex.exec(data)) !== null) {
      const ps = match[1];
      const pt = match[2];

      // OSC 0 and OSC 2 set the title
      if (ps === '0' || ps === '2') {
        // Match Ghostty's OSC title limit and omit control characters.
        const title = Array.from(pt, (char) =>
          char.charCodeAt(0) >= 0x20 && char.charCodeAt(0) !== 0x7f ? char : ''
        ).join('');
        if (
          title !== this.currentTitle &&
          title.length <= 255 &&
          new TextEncoder().encode(title).length <= 255
        ) {
          this.currentTitle = title;
          this.titleChangeEmitter.fire(title);
        }
      }
    }
  }

  // ============================================================================
  // Terminal Modes
  // ============================================================================

  /**
   * Query terminal mode state
   *
   * @param mode Mode number (e.g., 2004 for bracketed paste)
   * @param isAnsi True for ANSI modes, false for DEC modes (default: false)
   * @returns true if mode is enabled
   */
  public getMode(mode: number, isAnsi: boolean = false): boolean {
    this.assertOpen();
    return this.wasmTerm!.getMode(mode, isAnsi);
  }

  /**
   * Check if bracketed paste mode is enabled
   */
  public hasBracketedPaste(): boolean {
    this.assertOpen();
    return this.wasmTerm!.hasBracketedPaste();
  }

  /**
   * Check if focus event reporting is enabled
   */
  public hasFocusEvents(): boolean {
    this.assertOpen();
    return this.wasmTerm!.hasFocusEvents();
  }

  /**
   * Check if mouse tracking is enabled
   */
  public hasMouseTracking(): boolean {
    this.assertOpen();
    return this.wasmTerm!.hasMouseTracking();
  }

  // ============================================================================
  // IME Preedit API
  // ============================================================================

  /**
   * Draw active IME composition text (preedit) on the overlay canvas at the
   * current cursor position.  Call from compositionupdate.
   *
   * The overlay canvas is rendered on top of the main cell grid (pointer-events:
   * none, z-index 1) so incoming VT redraws cannot clobber the preedit text.
   *
   * @param text Active composition string from CompositionEvent.data
   */
  public setPreedit(text: string): void {
    if (!this.renderer) return;
    const buf = this.buffer?.active;
    if (!buf) return;
    const cursor = this.getVisualCursor();
    this.renderer.drawPreedit(text, cursor.x, cursor.y);
  }

  /**
   * Clear the IME preedit overlay.  Call from compositionend (or on commit).
   */
  public clearPreedit(): void {
    if (!this.renderer) return;
    this.renderer.clearPreedit();
  }
}
