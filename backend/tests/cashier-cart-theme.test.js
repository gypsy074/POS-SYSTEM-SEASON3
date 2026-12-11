const fs = require('fs');
const path = require('path');
const vm = require('vm');

const lottieScript = fs.readFileSync(
    path.resolve(__dirname, '..', '..', 'frontend', 'js', 'lottie-anim.js'),
    'utf8'
);

function findFillColors(value, colors = []) {
    if (!value || typeof value !== 'object') return colors;
    if (value.ty === 'fl' && value.c && Array.isArray(value.c.k)) {
        colors.push(value.c.k);
    }
    Object.values(value).forEach(child => findFillColors(child, colors));
    return colors;
}

describe('cashier empty-cart theme colors', () => {
    test('recreates the illustration with the current theme and destroys the old animation', async () => {
        let darkMode = false;
        const animations = [];
        const context = {
            document: {
                body: {
                    classList: {
                        contains(className) {
                            return className === 'dark' && darkMode;
                        }
                    }
                }
            },
            window: {
                lottie: {
                    loadAnimation(options) {
                        const instance = { destroy: jest.fn() };
                        animations.push({ options, instance });
                        return instance;
                    }
                }
            },
            WeakMap,
            Promise,
            Object,
            Array
        };
        const container = { dataset: {}, isConnected: true, innerHTML: '' };
        vm.createContext(context);
        vm.runInContext(lottieScript, context, { filename: 'frontend/js/lottie-anim.js' });

        await context.window.PosLottie.mountCartEmpty(container);
        expect(findFillColors(animations[0].options.animationData))
            .toContainEqual([0.992, 0.953, 0.922, 1]);

        darkMode = true;
        await context.window.PosLottie.mountCartEmpty(container);
        expect(animations[0].instance.destroy).toHaveBeenCalledTimes(1);
        expect(findFillColors(animations[1].options.animationData))
            .toContainEqual([0.18, 0.153, 0.125, 1]);

        darkMode = false;
        await context.window.PosLottie.mountCartEmpty(container);
        expect(animations[1].instance.destroy).toHaveBeenCalledTimes(1);
        expect(findFillColors(animations[2].options.animationData))
            .toContainEqual([0.992, 0.953, 0.922, 1]);
    });
});
