/**
 * Puts every function a module exports on a class's prototype, with the
 * descriptor a class method has (writable, configurable, not enumerable).
 *
 * A large service keeps its methods in one module per job, each written as
 * `function name(this: Service, ...)`, and declares them on the class with
 * `declare name: typeof module.name`. Callers, `jest.spyOn` and prototype
 * reads see the same methods as if the class body held them.
 */
export function installMethods(
  target: { prototype: object },
  ...modules: ReadonlyArray<Readonly<Record<string, unknown>>>
): void {
  for (const module of modules) {
    for (const [name, value] of Object.entries(module)) {
      if (typeof value !== 'function') continue;
      if (Object.prototype.hasOwnProperty.call(target.prototype, name)) {
        throw new Error(`installMethods: ${name} is already on the prototype`);
      }
      Object.defineProperty(target.prototype, name, {
        value,
        writable: true,
        configurable: true,
        enumerable: false,
      });
    }
  }
}
