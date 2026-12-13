import React from "react";
import { Composition } from "remotion";
import { Launch, type Aspect } from "./launch";

export const RemotionRoot: React.FC = () => {
  return (
    <>
      <Composition
        id="PrimeAI16x9"
        component={Launch}
        durationInFrames={900}
        fps={30}
        width={1920}
        height={1080}
        defaultProps={{ aspect: "16:9" as Aspect }}
      />
      <Composition
        id="PrimeAI9x16"
        component={Launch}
        durationInFrames={900}
        fps={30}
        width={1080}
        height={1920}
        defaultProps={{ aspect: "9:16" as Aspect }}
      />
      <Composition
        id="PrimeAI1x1"
        component={Launch}
        durationInFrames={900}
        fps={30}
        width={1080}
        height={1080}
        defaultProps={{ aspect: "1:1" as Aspect }}
      />
    </>
  );
};
