import { createRequire } from "node:module";
import {
  getPathFromState as getNavigationPathFromState,
  getStateFromPath as getNavigationStateFromPath,
  type NavigationState,
  type PathConfigMap,
} from "@react-navigation/core";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const expoRouter =
  require("expo-router/build/react-navigation/core/getPathFromState") as typeof import("expo-router/build/react-navigation/core/getPathFromState");

type ExpoPathState = Parameters<typeof expoRouter.getPathFromState>[0];

interface HomeParams {
  filter: string;
  page: string;
  redirect: string;
  unicode: string;
}

const homeScreens = {
  Home: {
    path: "home",
  },
};

const linkingOptions = {
  screens: homeScreens,
} satisfies { screens: PathConfigMap<{ Home: HomeParams }> };

const navigationState = {
  stale: false,
  type: "stack",
  key: "query-string-interop-stack",
  index: 0,
  routeNames: ["Home"],
  routes: [
    {
      key: "query-string-interop-home",
      name: "Home",
      params: {
        filter: "open",
        page: "2",
        redirect: "a b/c?d=e&f",
        unicode: "雪",
      },
    },
  ],
} satisfies NavigationState;

const expoNavigationState: ExpoPathState = navigationState;

function expectSerializedQuery(path: string): void {
  expect(path).toContain("home");
  expect(path).toContain("filter=open");
  expect(path).toContain("page=2");
  expect(path).toContain("redirect=a%20b%2Fc%3Fd%3De%26f");
  expect(path).toContain("unicode=%E9%9B%AA");
}

describe("query-string namespace interop", () => {
  it("serializes and parses through the real @react-navigation/core consumer", () => {
    const path = getNavigationPathFromState<{ Home: HomeParams }>(navigationState, linkingOptions);
    expectSerializedQuery(path);

    const state = getNavigationStateFromPath<{ Home: HomeParams }>(path, linkingOptions);
    expect(state?.routes[0]?.name).toBe("Home");
    expect(state?.routes[0]?.params).toEqual({
      filter: "open",
      page: "2",
      redirect: "a b/c?d=e&f",
      unicode: "雪",
    });
  });

  it("serializes through Expo Router's compiled react-navigation/core consumer", () => {
    expectSerializedQuery(
      expoRouter.getPathFromState<{ Home: HomeParams }>(expoNavigationState, {
        screens: homeScreens,
      }),
    );
  });

  it("keeps malformed percent bytes literal through the real parser", () => {
    const state = getNavigationStateFromPath<{ Home: HomeParams }>(
      "/home?bad=%E0%A4%A&filter=open",
      linkingOptions,
    );
    expect(state?.routes[0]?.params).toMatchObject({
      bad: "%E0%A4%A",
      filter: "open",
    });
  });
});
