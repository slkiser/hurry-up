// The Pi 0.84.4/0.86.1 active-tool API over a fake's registered tools, as AgentSession provides it: every registered
// extension tool starts active, and setActiveTools keeps only registered names, in the given order. `log` records each set.
export function piToolApi(tools, log = []) {
  let active = null;
  const known = () => Object.values(tools);
  return {
    getAllTools: () => known().map(t => ({ name: t.name, description: t.description, parameters: t.parameters })),
    getActiveTools: () => [...(active ?? known().map(t => t.name))],
    setActiveTools: names => {
      active = names.filter(name => known().some(t => t.name === name));
      log.push([...active]);
    }
  };
}
