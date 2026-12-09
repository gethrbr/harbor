/**
 * `/map`, the old address of the memory graph. The graph is its own page
 * now (`/graph`), so an old link lands there, keeping any filter it carried.
 */
import { Navigate, useLocation } from "react-router";

import { typeFrom } from "@/components/km/manager";
import { graphPath, KM_NAMES } from "@/components/km/paths";

export function meta() {
  return [{ title: `${KM_NAMES.map} | Harbor` }];
}

export default function MapRoute(): React.ReactElement {
  const { search } = useLocation();
  const params = new URLSearchParams(search);
  return <Navigate replace to={graphPath(params, typeFrom(params))} />;
}
