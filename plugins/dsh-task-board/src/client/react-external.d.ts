declare module '*.css' {
  const cssText: string
  export default cssText
}

declare module 'react' {
  export type Key = string | number
  export type ReactText = string | number
  export type ReactNode =
    | ReactElement
    | ReactText
    | boolean
    | null
    | undefined
    | ReadonlyArray<ReactNode>

  export interface ReactElement<P = Record<string, unknown>> {
    type: unknown
    props: P
    key: Key | null
  }

  export interface RefObject<T> {
    readonly current: T | null
  }

  export interface MutableRefObject<T> {
    current: T
  }

  export type Ref<T> =
    | RefObject<T>
    | MutableRefObject<T>
    | ((instance: T | null) => void)
    | null

  export type CSSProperties = Partial<Record<string, string | number>> & {
    [customProp: `--${string}`]: string | number | undefined
  }

  export type DependencyList = ReadonlyArray<unknown>
  export type SetStateAction<S> = S | ((prevState: S) => S)
  export type Dispatch<A> = (value: A) => void

  export interface SyntheticEvent<T = Element, E = Event> {
    nativeEvent: E
    currentTarget: EventTarget & T
    target: EventTarget
    bubbles: boolean
    cancelable: boolean
    defaultPrevented: boolean
    preventDefault(): void
    stopPropagation(): void
  }

  export interface MouseEvent<T = Element> extends SyntheticEvent<T, globalThis.MouseEvent> {
    clientX: number
    clientY: number
    button: number
    metaKey: boolean
    ctrlKey: boolean
    shiftKey: boolean
    altKey: boolean
  }

  export interface PointerEvent<T = Element> extends MouseEvent<T> {
    pointerId: number
    pointerType: string
  }

  export interface KeyboardEvent<T = Element> extends SyntheticEvent<T, globalThis.KeyboardEvent> {
    key: string
    code: string
    metaKey: boolean
    ctrlKey: boolean
    shiftKey: boolean
    altKey: boolean
    repeat: boolean
  }

  export interface ChangeEvent<T = Element> extends SyntheticEvent<T, Event> {
    target: EventTarget & T
  }

  export interface FormEvent<T = Element> extends SyntheticEvent<T, Event> {}

  export interface CompositionEvent<T = Element>
    extends SyntheticEvent<T, globalThis.CompositionEvent> {
    data: string
  }

  export interface FocusEvent<T = Element> extends SyntheticEvent<T, globalThis.FocusEvent> {}

  export interface DOMAttributes<T> {
    children?: ReactNode
    dangerouslySetInnerHTML?: { __html: string }
    className?: string
    style?: CSSProperties
    id?: string
    title?: string
    role?: string
    tabIndex?: number
    draggable?: boolean
    'aria-label'?: string
    'aria-hidden'?: boolean | 'true' | 'false'
    'aria-expanded'?: boolean
    'aria-selected'?: boolean
    'aria-pressed'?: boolean
    'aria-checked'?: boolean
    'aria-modal'?: boolean
    'aria-live'?: 'off' | 'polite' | 'assertive'
    'aria-controls'?: string
    'aria-describedby'?: string
    'data-task-id'?: string
    'data-row-key'?: string
    'data-msg-id'?: string
    'data-stage'?: string
    'data-section'?: string
    'data-testid'?: string
    onClick?: (event: MouseEvent<T>) => void
    onDoubleClick?: (event: MouseEvent<T>) => void
    onContextMenu?: (event: MouseEvent<T>) => void
    onMouseDown?: (event: MouseEvent<T>) => void
    onMouseUp?: (event: MouseEvent<T>) => void
    onMouseEnter?: (event: MouseEvent<T>) => void
    onMouseLeave?: (event: MouseEvent<T>) => void
    onPointerDown?: (event: PointerEvent<T>) => void
    onPointerMove?: (event: PointerEvent<T>) => void
    onPointerUp?: (event: PointerEvent<T>) => void
    onPointerCancel?: (event: PointerEvent<T>) => void
    onKeyDown?: (event: KeyboardEvent<T>) => void
    onKeyUp?: (event: KeyboardEvent<T>) => void
    onFocus?: (event: FocusEvent<T>) => void
    onBlur?: (event: FocusEvent<T>) => void
    onChange?: (event: ChangeEvent<T>) => void
    onInput?: (event: FormEvent<T>) => void
    onSubmit?: (event: FormEvent<T>) => void
    onCompositionStart?: (event: CompositionEvent<T>) => void
    onCompositionEnd?: (event: CompositionEvent<T>) => void
    onScroll?: (event: SyntheticEvent<T>) => void
  }

  export interface HTMLProps<T> extends DOMAttributes<T> {
    ref?: Ref<T>
    href?: string
    target?: string
    rel?: string
    type?: string
    value?: string | number | readonly string[]
    defaultValue?: string | number | readonly string[]
    checked?: boolean
    defaultChecked?: boolean
    placeholder?: string
    disabled?: boolean
    readOnly?: boolean
    autoFocus?: boolean
    autoComplete?: string
    rows?: number
    min?: number | string
    max?: number | string
    step?: number | string
    name?: string
    accept?: string
    capture?: boolean | 'user' | 'environment'
    multiple?: boolean
    src?: string
    alt?: string
    loading?: 'lazy' | 'eager'
    htmlFor?: string
    key?: Key | null
  }

  export interface SVGProps<T> extends DOMAttributes<T> {
    ref?: Ref<T>
    width?: number | string
    height?: number | string
    viewBox?: string
    fill?: string
    stroke?: string
    strokeWidth?: number | string
    strokeLinecap?: 'butt' | 'round' | 'square'
    strokeLinejoin?: 'miter' | 'round' | 'bevel'
    strokeDasharray?: string | number
    strokeDashoffset?: string | number
    opacity?: number | string
    d?: string
    cx?: number | string
    cy?: number | string
    r?: number | string
    rx?: number | string
    ry?: number | string
    x?: number | string
    y?: number | string
    x1?: number | string
    y1?: number | string
    x2?: number | string
    y2?: number | string
    points?: string
    textAnchor?: 'start' | 'middle' | 'end'
    fontSize?: number | string
    fontWeight?: number | string
    xmlns?: string
    key?: Key | null
  }

  export type ComponentType<P = Record<string, unknown>> = (props: P) => ReactNode

  export const Fragment: unique symbol

  export function createElement(
    type: unknown,
    props?: Record<string, unknown> | null,
    ...children: ReactNode[]
  ): ReactElement

  export function useState<S>(initialState: S | (() => S)): [S, Dispatch<SetStateAction<S>>]
  export function useEffect(effect: () => void | (() => void), deps?: DependencyList): void
  export function useLayoutEffect(effect: () => void | (() => void), deps?: DependencyList): void
  export function useMemo<T>(factory: () => T, deps: DependencyList): T
  export function useCallback<T extends (...args: never[]) => unknown>(
    callback: T,
    deps: DependencyList,
  ): T
  export function useRef<T>(initialValue: T): MutableRefObject<T>
  export function useRef<T>(initialValue: T | null): RefObject<T>

  const ReactDefault: {
    Fragment: typeof Fragment
    createElement: typeof createElement
    useState: typeof useState
    useEffect: typeof useEffect
    useLayoutEffect: typeof useLayoutEffect
    useMemo: typeof useMemo
    useCallback: typeof useCallback
    useRef: typeof useRef
  }

  export default ReactDefault
}

declare module 'react-dom' {
  export function createPortal(
    children: import('react').ReactNode,
    container: Element | DocumentFragment,
  ): import('react').ReactNode
  const ReactDOMDefault: {
    createPortal: typeof createPortal
  }
  export default ReactDOMDefault
}

declare namespace JSX {
  type Element = import('react').ReactElement
  interface IntrinsicAttributes {
    key?: import('react').Key | null
  }
  interface IntrinsicElements {
    div: import('react').HTMLProps<HTMLDivElement>
    span: import('react').HTMLProps<HTMLSpanElement>
    p: import('react').HTMLProps<HTMLParagraphElement>
    h1: import('react').HTMLProps<HTMLHeadingElement>
    h2: import('react').HTMLProps<HTMLHeadingElement>
    h3: import('react').HTMLProps<HTMLHeadingElement>
    strong: import('react').HTMLProps<HTMLElement>
    small: import('react').HTMLProps<HTMLElement>
    em: import('react').HTMLProps<HTMLElement>
    i: import('react').HTMLProps<HTMLElement>
    code: import('react').HTMLProps<HTMLElement>
    pre: import('react').HTMLProps<HTMLPreElement>
    a: import('react').HTMLProps<HTMLAnchorElement>
    button: import('react').HTMLProps<HTMLButtonElement>
    input: import('react').HTMLProps<HTMLInputElement>
    textarea: import('react').HTMLProps<HTMLTextAreaElement>
    select: import('react').HTMLProps<HTMLSelectElement>
    option: import('react').HTMLProps<HTMLOptionElement>
    label: import('react').HTMLProps<HTMLLabelElement>
    form: import('react').HTMLProps<HTMLFormElement>
    header: import('react').HTMLProps<HTMLElement>
    main: import('react').HTMLProps<HTMLElement>
    nav: import('react').HTMLProps<HTMLElement>
    section: import('react').HTMLProps<HTMLElement>
    aside: import('react').HTMLProps<HTMLElement>
    ul: import('react').HTMLProps<HTMLUListElement>
    li: import('react').HTMLProps<HTMLLIElement>
    img: import('react').HTMLProps<HTMLImageElement>
    svg: import('react').SVGProps<SVGSVGElement>
    path: import('react').SVGProps<SVGPathElement>
    rect: import('react').SVGProps<SVGRectElement>
    circle: import('react').SVGProps<SVGCircleElement>
    line: import('react').SVGProps<SVGLineElement>
    polyline: import('react').SVGProps<SVGPolylineElement>
    polygon: import('react').SVGProps<SVGPolygonElement>
    text: import('react').SVGProps<SVGTextElement>
  }
}
