# Lake water

Water uses a damped linear surface-wave approximation and a shared analytic wind field.
The persistent height/velocity state advances at a fixed time step through TSL passes on
two alternating WebGPU render targets.
Pointer impulses have bounded strength and a volume-balanced pressure profile.

The terrain mask reflects waves at banks and the outer border absorbs outgoing waves.
The transferred depth atlas slows propagation and increases damping in the shallows,
so an approaching crest loses energy before it reaches the shore.
The surface combines simulated gradients and directional wind waves with reflections,
refraction, caustics and direct light. Textures retain explicit color-space, depth and
orientation handling across passes. Rain and pointer interactions remain independent inputs.

Wind waves use crossing directions and shorter transverse packets at small wavelengths. Below the
reference wind every band scales with the filtered wind, so calm air leaves a nearly still lake;
above it long waves grow more slowly than short ones. Capillary ripples follow the wind alone:
rain adds rings and roughness, not travelling waves.
Shading-only capillary ripples are 32 seeded downwind components with cos⁸ spreading and a
near-saturated spectrum, so no crossing pair dominates the slope and draws a lattice; they fade with
the pixel footprint, sharpen glints and break up reflections without changing the shared height field.
Rain adds a jittered field of expanding rings whose density follows rain intensity, roughens the
whole surface so reflections dull, and turns rings below a pixel into roughness and brief impact
specks instead of aliasing. Each ring is filtered along its radial direction, preserving detail
across the lake when perspective stretches pixels in depth. Individual impacts fade into
roughness once a pixel spans several rain cells, rather than disappearing in a foreground band.
Sun glitter, subsurface glow and shafts are direct sun
and follow the cloud shadow. The water is a clear,
temperate lake's: pure water absorbs red far more than green, and a little phytoplankton and
dissolved matter take some blue, so clear water absorbs about (0.36, 0.16, 0.15) per metre in
red, green and blue and rain-murky water more (0.72, 0.45, 0.5). Light through it turns a soft
blue-green over the sand of the shallows, the bed stays visible a few metres down (a Secchi depth
of about 4–5 m), and the scatter body, dim and green-teal, darkens toward a deep teal with depth.
The boreal shore before used a humic lake's optics (blue absorbed at about 1 /m, tea-amber
shallows, olive-brown depths), which read as murky against a summer broadleaf wood. Near the
camera the reflection is held below Fresnel so the shallow bed shows through, but only down to
0.4: at 20–30 m from a 2.5 m eye Fresnel is already 0.3–0.5, and the dark water hides its bed
past a few metres anyway. Light reaching the bed is attenuated by depth on the way down
as well as up. Daylight glitter is a glitter path ([Cox and Munk 1954](https://doi.org/10.1364/JOSA.44.000838)):
the shaded normal carries the resolved waves, and the facets below a pixel spread round it with a
slope variance of 0.006–0.02 (calm to agitated), so the sun's reflection is a continuous column
rather than glints scattered over the whole lake. Inside it, facets that face the sun exactly flash
as short dashes along the wave crests (7 by 34 cycles per metre, across and along the view, so
foreshortening leaves them flat, as real glints look) and twinkle as two crossing noise fields
move; once a dash falls below a pixel it resolves to its mean, so far water glows evenly instead
of aliasing. The former glints, a per-cell jittered normal raised to the 350th power, salted the
lake with isolated white pixels far outside the sun's path. A pale green subsurface glow sits on
top of the reflected and transmitted light. At night the short capillary glints fade and the
glitter follows the moon, with a wider slope variance (0.032–0.07) so its path runs long; the bed takes a dim tint that fades with depth, so only the shallows stay
visible over near-black water. Shoreline
foam is a bright animated band whose width follows wave arrival. Calm water leaves only a trace
of it in patches; far away, where the band is held at a pixel and a half so it does not alias,
its coverage falls gradually. Between crests, irregular retained rafts keep the foam visible
against the dark banks; the advancing front breaks into smaller fragments rather than
outlining every shore in white.

The bed capture carries a simple seabed: dune relief in the depth field, wave-ripple
stripes and shallow normal relief on the sand, filtered fine grain in its color and roughness,
and dark meadow patches aligned with instanced seagrass tufts that
sway in the vertex shader between 0.8 and 2.6 m deep, instanced rocks from the lake-bed
stones plus larger separated hero rocks, and a spotted ray gliding a deep-water circuit
with damped vertical follow and a blob shadow on the sand. Bed props share the capture layer, lighting, cloud shadows
and caustics with the floor; the ray rides the fish layer so it refracts like the shoals, towing a Kelvin V wake with transverse arcs and foam.
Daylight god-ray shafts drift in the water column where the view looks down into mid depths. Refraction bends with depth-gated wave slopes and a chromatic offset on desktop, reflection distortion calms with distance, and sun glitter fires thresholded HDR sparkles over its lobe.
The analytic wind field drives CPU motion, surface normals and caustics; the GPU field adds
recent impulses to the visible surface. Reflection filtering follows
the water roughness without an additional blur floor; the environment probe uses 256-pixel
faces on desktop and 128-pixel faces on mobile. The probe refreshes one face at a time, so
sky seen through the planar mirror comes instead from a sky-only cube (128-pixel faces, 64 on
low power) rendered every frame: clouds the cursor clears show in the lake as soon as in the
sky. Past the frame's left and right edges the mirror repeats folded, so the banks carry on;
above and below it only the sky cube is left. The lake no longer samples the filtered probe, which
drew a dark patch along the edge of the frame.

The mirror composes the sky by its alpha, so every opaque material must write 1 there. Foliage uses
alpha-to-coverage, for which three keeps the partial coverage in the written alpha: the material
forces it to 1 in single-sampled passes (`foliageMaterial` in `vegetation.ts`), or sky shows through
each leaf rim and reflected crowns turn into pale lace.

The solver does not model nonlinear breaking waves or volumetric fluid flow. Its
depth response is a bounded shallow-water approximation rather than a full dispersion
model. Catch-up is bounded to prevent an unresponsive frame from creating an unstable burst.
World generation and interaction sampling remain on the CPU; scene composition and water
passes use node materials.

Rapier couples rigid bodies to the surface without stepping the wave field itself. A
bounded CPU contact sampler combines the wind field with recent GPU-bound impulses; it
provides the height for rain, pointer hits, droplets, curtain landings and buoyancy without
reading the GPU field each frame. Pointer bursts start a local surface wave immediately and
shove a floater only when the impact footprint touches its hull. Propagating waves move
floaters through buoyancy as they arrive. Floaters
join the fish capture, so their submerged half refracts through the surface, and each reports its
waterline circle so the lake draws a thin meniscus ring where it crosses the moving surface.
The buoy can be picked with mouse, touch or pen, using a small screen-space hit tolerance.
A damped spring (`GRAB` in `floating-bodies.ts`) pulls it toward a camera-facing drag plane, or
along the water just under its resting level once the pointer goes below the waterline, so the
body lags, overshoots a little and still collides with terrain, boulders and the floating leaves.
Held, it keeps the water's forces: drag toward the surface's own motion and the buoyancy of its
wetted share, so it bobs on passing waves and slows in the water. Dragged through the lake it
leaves a trough every 12 cm travelled (broad, bounded impulses into the shared field), plunging
in or tearing out throws a splash, and a drag faster than 1.1 m/s throws spray, all through the
lake splashes and their sounds. Releasing restores gravity and bounded throw momentum; cancellation, capture loss and blur
release it safely. A dry buoy re-entering the lake sends a wave and droplets back to the shared
surface. Grabbing takes priority over the lake's hold, flick and double-tap gestures.

Occasionally a leaf detaches from a rendered crown over open water, flutters down under
gravity, aerodynamic drag and wind, then sends a small ripple and floats with the surface.
Only crowns near the visible shore contribute; the same bounded pool of six leaves (two on
mobile) recycles every 8–18 seconds, with a four-second fade at the end of each 45-second
lifetime. Reduced motion freezes the leaves and disables shedding and grabbing.
Leaf surfaces show a midrib and angled veins, while the buoy keeps a finer, smoother grain;
their separate roughness and relief share one instanced material. Procedural details fade
with the pixel footprint rather than flickering as the props recede.

The waterfall's mirror draws low-poly parcels using the live curtain's position, velocity and
foam streams. Cursor deflections and the closing gap therefore follow the visible fall,
without rerunning the fluid capture and filters for the reflection camera.

Shore splashes and pointer bursts fly droplets as dynamic
bodies whose water landings return impulses to the field. Terrain collision events supply
near-shore impacts. The buoy and drifting leaves receive buoyancy and drag at several body
points, allowing torque from uneven waves. Continuous collision detection is enabled only
for curtain parcels near the moving blocker.

Impulses with a non-finite position, radius or velocity, or off the field, are refused before
they reach the field or the CPU contacts (`waterImpulse`), contact samples never return NaN, and
a field cell that turns non-finite restarts at rest on the next step instead of spreading.
Unit tests cover equations, fixed-step behavior, impulse bounds, shore handling and wind.
Verifying the GPU water solver requires a genuine WebGPU adapter. Use the production benchmark to
inspect seeded water at rest, during interaction and in rain; compare like-for-like captures.

References: [Evan Wallace's water](https://madebyevan.com/webgl-water/),
[GPU Gems' 2D wave equation](https://developer.nvidia.com/gpugems/gpugems2/part-vi-simulation-and-numerical-algorithms/chapter-44-gpu-framework-solving),
[fixed time steps](https://gafferongames.com/post/fix_your_timestep/).
